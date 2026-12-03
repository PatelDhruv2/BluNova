import { Kafka, Partitioners } from "kafkajs"
import dotenv from "dotenv"
import { PrismaClient } from "@prisma/client"
import { redisClient } from "./redis.js"
import type { Server } from "socket.io"
import { MODERATION_RESULTS_TOPIC, MODERATION_TOPIC } from "./topics.js"

dotenv.config()

const kafka = new Kafka({
  clientId: "streaming-backend",
  brokers: (process.env.KAFKA_BROKERS || "localhost:29092")
    .split(",")
    .map((broker) => broker.trim()),
})

const producer = kafka.producer({ createPartitioner: Partitioners.LegacyPartitioner })
const prisma = new PrismaClient()
let producerConnect: Promise<void> | undefined

async function ensureProducerConnected() {
  producerConnect ??= producer.connect().catch((error) => {
    producerConnect = undefined
    throw error
  })
  await producerConnect
}

export async function publishModerationJob(job: {
  id: string
  streamId: string
  message: string
}) {
  await ensureProducerConnected()
  await producer.send({
    topic: MODERATION_TOPIC,
    messages: [{ key: job.streamId, value: JSON.stringify(job) }],
  })
}

type ModerationResult = {
  id: string
  streamId: string
  flagged: boolean
}

async function redactCachedMessage(streamId: string, messageId: string) {
  const key = `stream:messages:${streamId}`
  const rows = await redisClient.lrange(key, 0, -1)

  for (let index = 0; index < rows.length; index += 1) {
    try {
      const row = JSON.parse(rows[index])
      if (row.id === messageId && row.message !== "Deleted by mod") {
        await redisClient.lset(
          key,
          index,
          JSON.stringify({ ...row, message: "Deleted by mod", moderated: true })
        )
        return
      }
    } catch {
      console.error("Could not parse cached chat message during moderation")
    }
  }
}

export async function startModerationResultsConsumer(io: Server) {
  const consumer = kafka.consumer({ groupId: "chat-moderation-results-backend" })
  await consumer.connect()
  await consumer.subscribe({ topic: MODERATION_RESULTS_TOPIC, fromBeginning: true })

  await consumer.run({
    eachMessage: async ({ message }) => {
      if (!message.value) return

      const result = JSON.parse(message.value.toString()) as ModerationResult
      if (!result.id || !result.streamId || typeof result.flagged !== "boolean") {
        console.error("Ignoring invalid chat moderation result")
        return
      }

      if (result.flagged) {
        await prisma.message.update({
          where: { id: result.id },
          data: { message: "Deleted by mod" },
        })
        await redactCachedMessage(result.streamId, result.id)
      }

      io.to(result.streamId).emit("message-moderated", {
        id: result.id,
        status: result.flagged ? "blocked" : "approved",
        ...(result.flagged ? { message: "##Deleted by mod##" } : {}),
      })
    },
  })
}
