import mongoose from 'mongoose'

let connected = false

export function assertNotProdUri(uri: string) {
  if (process.env.NODE_ENV !== 'test') return
  const isProd = uri.startsWith('mongodb+srv:') || uri.includes('mflow.3nrxnbl.mongodb.net')
  if (isProd) {
    throw new Error(`refusing to connect to a production database under NODE_ENV=test: ${uri.replace(/\/\/[^@]*@/, '//***@')}`)
  }
}

export async function connectDB() {
  if (connected) return
  const uri = process.env.MONGODB_URI!
  assertNotProdUri(uri)
  await mongoose.connect(uri)
  connected = true
  console.log('MongoDB connected')
}
