import { afterAll, afterEach, beforeAll } from 'vitest'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'

let mongod: MongoMemoryServer

beforeAll(async () => {
  process.env.NODE_ENV = 'test'
  mongod = await MongoMemoryServer.create()
  process.env.MONGODB_URI = mongod.getUri() // mongodb://127.0.0.1:.../...
})

afterEach(async () => {
  // Only wipe collections when mongoose is actually connected (DB-integration tests).
  // Pure-function tests never call connectDB(), so readyState is 0 — skip cleanup.
  if (mongoose.connection.readyState !== 1) return
  const { collections } = mongoose.connection
  for (const key of Object.keys(collections)) {
    await collections[key].deleteMany({})
  }
})

afterAll(async () => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect()
  }
  await mongod.stop()
})
