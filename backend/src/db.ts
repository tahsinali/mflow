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
  // MONGODB_DB overrides the database in the URI. Set it (e.g. mflow_dev) in local .env so localhost
  // is physically walled off from the prod `mflow` db; unset in prod, so the URI's db is used.
  const dbName = process.env.MONGODB_DB
  await mongoose.connect(uri, dbName ? { dbName } : {})
  connected = true
  console.log(`MongoDB connected → db "${mongoose.connection.name}"`)
}
