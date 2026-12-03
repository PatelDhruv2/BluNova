import { Server } from "socket.io"
import http from "http"
import { PrismaClient } from "@prisma/client"
import { redisClient } from "./redis.js"
import jwt from "jsonwebtoken"
import dotenv from "dotenv"
import { publishModerationJob, startModerationResultsConsumer } from "./kafka.js"
dotenv.config()

const JWT_SECRET = process.env.JWT_SECRET!
const prisma = new PrismaClient()

// ---------------------------------------------
// 🔥 SAFE INCR / DECR HELPERS
// ---------------------------------------------
async function safeIncr(key: string) {
  const val = await redisClient.get(key)
  if (val === null || isNaN(Number(val))) {
    await redisClient.set(key, 0)
  }
  return redisClient.incr(key)
}

async function safeDecr(key: string) {
  const val = await redisClient.get(key)
  if (val === null || isNaN(Number(val))) {
    await redisClient.set(key, 0)
    return 0
  }
  return redisClient.decr(key)
}

export const setupSocket = (server: http.Server) => {

  console.log("✅ Setting up Socket.io server...")

  const io = new Server(server, {
    cors: {
      origin: process.env.FRONTEND_URL || "http://localhost:5173",
      methods: ["GET", "POST"],
      credentials: true
    }
  })

  void startModerationResultsConsumer(io).catch((error) => {
    console.error("Failed to start chat moderation result consumer:", error)
  })

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token
    if (typeof token !== "string" || !token) {
      return next(new Error("Authentication token is missing"))
    }

    try {
      socket.data.user = jwt.verify(token, JWT_SECRET)
      next()
    } catch {
      next(new Error("Invalid or expired authentication token"))
    }
  })

  io.on("connection", (socket) => {

    console.log("✅ User connected:", socket.id)

    // Track which stream user is inside
    let currentStreamId: string | null = null


    // --------------------------------------------------
    // 🔥 JOIN STREAM
    // --------------------------------------------------
    socket.on("join-stream", async (streamId: string) => {
      try {
        currentStreamId = streamId

        socket.join(streamId)

        await safeIncr(`stream:viewers:${streamId}`)
        const count = Number(await redisClient.get(`stream:viewers:${streamId}`) || 0)
        io.to(streamId).emit("viewer_count", count)

        socket.to(streamId).emit("user-joined", socket.id)

      } catch (error) {
        console.error("❌ join-stream error:", error)
      }
    })
    socket.on("leave-stream", async () => {
      try {
        if (!currentStreamId) return

        socket.leave(currentStreamId)

        await safeDecr(`stream:viewers:${currentStreamId}`)
        const count = Number(await redisClient.get(`stream:viewers:${currentStreamId}`) || 0)
        io.to(currentStreamId).emit("viewer_count", count)

        socket.to(currentStreamId).emit("user-left", socket.id)

        currentStreamId = null

      } catch (error) {
        console.error("❌ leave-stream error:", error)
      }
    })


    // --------------------------------------------------
    // 🔥 SEND MESSAGE
    // --------------------------------------------------
    socket.on("send-message", async ({ streamId, message }) => {
      try {
        if (!streamId || !message) return

        const user = socket.data.user.name || "Anonymous"

        const savedMessage = await prisma.message.create({
          data: { streamId, user, message }
        })

        await redisClient.rpush(
          `stream:messages:${streamId}`,
          JSON.stringify(savedMessage)
        )

        const chatMessage = {
          id: savedMessage.id,
          streamId,
          user: savedMessage.user,
          message: savedMessage.message,
          time: savedMessage.createdAt,
          moderationStatus: "pending" as const,
        }

        // Show messages immediately while moderation happens asynchronously in Kafka.
        io.to(streamId).emit("receive-message", chatMessage)
        await publishModerationJob({
          id: savedMessage.id,
          streamId,
          message: savedMessage.message,
        })

      } catch (error) {
        console.error("❌ send-message error:", error)
      }
    })


    // --------------------------------------------------
    // 🔥 DISCONNECT → AUTO LEAVE STREAM
    // --------------------------------------------------
    socket.on("disconnect", async () => {
      console.log("❌ User disconnected:", socket.id)

      if (currentStreamId) {
        await safeDecr(`stream:viewers:${currentStreamId}`)
        const count = Number(await redisClient.get(`stream:viewers:${currentStreamId}`) || 0)
        io.to(currentStreamId).emit("viewer_count", count)
        socket.to(currentStreamId).emit("user-left", socket.id)
      }
    })

  })

  return io
}
