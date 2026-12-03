import dotenv from "dotenv"
import { Kafka, Partitioners } from "kafkajs"
import { MODERATION_RESULTS_TOPIC, MODERATION_TOPIC } from "../config/topics.js"

dotenv.config()

const apiKey = process.env.OPENAI_API_KEY
if (!apiKey) {
  throw new Error("OPENAI_API_KEY is required by the moderation worker")
}

const kafka = new Kafka({
  clientId: "stream-chat-moderation-worker",
  brokers: (process.env.KAFKA_BROKERS || "kafka:19092")
    .split(",")
    .map((broker) => broker.trim()),
})

const consumer = kafka.consumer({ groupId: "stream-chat-moderation-workers" })
const producer = kafka.producer({ createPartitioner: Partitioners.LegacyPartitioner })
const model = process.env.OPENAI_MODERATION_MODEL || "omni-moderation-latest"

type ModerationJob = {
  id: string
  streamId: string
  message: string
}

async function moderate(message: string): Promise<boolean> {
  const response = await fetch("https://api.openai.com/v1/moderations", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, input: message }),
    signal: AbortSignal.timeout(20_000),
  })

  if (!response.ok) {
    throw new Error(`OpenAI moderation request failed with HTTP ${response.status}`)
  }

  const body = (await response.json()) as {
    results?: Array<{ flagged?: boolean }>
  }
  const flagged = body.results?.[0]?.flagged
  if (typeof flagged !== "boolean") {
    throw new Error("OpenAI returned an invalid moderation response")
  }
  return flagged
}

async function start() {
  await producer.connect()
  await consumer.connect()
  await consumer.subscribe({ topic: MODERATION_TOPIC, fromBeginning: true })

  console.log("Chat moderation worker connected")

  await consumer.run({
    eachMessage: async ({ message, heartbeat }) => {
      if (!message.value) return

      const job = JSON.parse(message.value.toString()) as ModerationJob
      if (!job.id || !job.streamId || typeof job.message !== "string") {
        console.error("Skipping invalid chat moderation job")
        return
      }

      const flagged = await moderate(job.message)
      await producer.send({
        topic: MODERATION_RESULTS_TOPIC,
        messages: [
          {
            key: job.streamId,
            value: JSON.stringify({ id: job.id, streamId: job.streamId, flagged }),
          },
        ],
      })
      await heartbeat()
      console.log(`Moderated message ${job.id}: ${flagged ? "blocked" : "approved"}`)
    },
  })
}

start().catch((error) => {
  console.error("Chat moderation worker failed:", error)
  process.exitCode = 1
})
