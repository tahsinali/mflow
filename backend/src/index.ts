import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import { connectDB } from './db'
import usersRouter from './routes/users'

const app = express()
app.use(cors())
app.use(express.json())

app.get('/health', (_, res) => res.json({ ok: true }))
app.use('/api/users', usersRouter)

const PORT = process.env.PORT || 4000
connectDB().then(() => {
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`))
})

export default app
