import 'dotenv/config'
import { connectDB } from './db'

connectDB().then(() => {
  console.log('SUCCESS')
  process.exit(0)
}).catch((err: Error) => {
  console.error(err.message)
  process.exit(1)
})
