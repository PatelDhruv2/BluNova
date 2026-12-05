import { Kafka, Partitioners } from "kafkajs"
import dotenv from "dotenv"
import { PrismaClient } from "@prisma/client"
import { redisClient } from "./redis.js"
import type { Server } from "socket.io"
import {
  CHAT_SUMMARY_RESULTS_TOPIC,
  CHAT_SUMMARY_TOPIC,
  MODERATION_RESULTS_TOPIC,
  MODERATION_TOPIC,
} from "./topics.js"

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
const pendingSummaries = new Map<
  string,
  { resolve: (summary: string) => void; reject: (error: Error) => void; timeout: NodeJS.Timeout }
>()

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

export async function requestChatSummary(job: {
  requestId: string
  streamId: string
  messages: Array<{ user: string; message: string }>
}): Promise<string> {
  let resolveSummary!: (summary: string) => void
  let rejectSummary!: (error: Error) => void
  const result = new Promise<string>((resolve, reject) => {
    resolveSummary = resolve
    rejectSummary = reject
  })
  void result.catch(() => {})
  const timeout = setTimeout(() => {
    pendingSummaries.delete(job.requestId)
    rejectSummary(new Error("Summary worker timed out. Check that the Kafka workers are running."))
  }, 90_000)

  pendingSummaries.set(job.requestId, {
    resolve: resolveSummary,
    reject: rejectSummary,
    timeout,
  })

  try {
    await ensureProducerConnected()
    if (!pendingSummaries.has(job.requestId)) return await result
    await producer.send({
      topic: CHAT_SUMMARY_TOPIC,
      messages: [{ key: job.streamId, value: JSON.stringify(job) }],
    })
    return await result
  } catch (error) {
    cancelChatSummaryRequest(job.requestId, error instanceof Error ? error : new Error("Could not queue summary"))
    throw error
  }
}

export function cancelChatSummaryRequest(requestId: string, reason = new Error("Summary request cancelled")) {
  const pending = pendingSummaries.get(requestId)
  if (!pending) return
  clearTimeout(pending.timeout)
  pendingSummaries.delete(requestId)
  pending.reject(reason)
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
  await consumer.subscribe({ topic: CHAT_SUMMARY_RESULTS_TOPIC, fromBeginning: true })

  await consumer.run({
    eachMessage: async ({ topic, message }) => {
      if (!message.value) return

      if (topic === CHAT_SUMMARY_RESULTS_TOPIC) {
        const result = JSON.parse(message.value.toString()) as {
          requestId: string
          summary?: string
          error?: string
        }
        const pending = pendingSummaries.get(result.requestId)
        if (!pending) return

        clearTimeout(pending.timeout)
        pendingSummaries.delete(result.requestId)
        if (result.error) pending.reject(new Error(result.error))
        else if (result.summary) pending.resolve(result.summary)
        else pending.reject(new Error("The summary worker returned an empty response"))
        return
      }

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

      console.info(`Moderation verdict for ${result.id}: ${result.flagged ? "blocked" : "approved"}`)

      io.to(result.streamId).emit("message-moderated", {
        id: result.id,
        status: result.flagged ? "blocked" : "approved",
        ...(result.flagged ? { message: "Deleted by mod" } : {}),
      })
    },
  })
}
