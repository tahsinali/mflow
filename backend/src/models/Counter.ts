import mongoose from 'mongoose'

// Generic atomic sequence store. key encodes its scope, e.g. "shortid:<org>:<code>:<yyyymmdd>".
const CounterSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  seq: { type: Number, default: 0 },
})

export default mongoose.model('Counter', CounterSchema)
