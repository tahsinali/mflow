import { Schema, model } from 'mongoose'

const ParsedLineSchema = new Schema({
  date: { type: String, default: null }, description: { type: String, default: '' },
  counterparty: { type: String, default: null }, direction: String, amount: Number,
  suggestedCategory: { type: String, default: null },
}, { _id: false })

// Short-lived tamper-proof home for a parsed statement between /resolve and /commit. Commit reads
// amounts/dates from HERE, never from the request body.
const BankStatementParseCacheSchema = new Schema({
  orgId: { type: String, required: true },
  fileHash: { type: String, required: true },
  fileUrl: { type: String, default: null },
  month: { type: String, default: null }, accountLabel: { type: String, default: null },
  openingBalance: { type: Number, default: null }, closingBalance: { type: Number, default: null },
  parsedLines: { type: [ParsedLineSchema], default: [] },
  createdAt: { type: Date, default: Date.now },
})

BankStatementParseCacheSchema.index({ orgId: 1, fileHash: 1 }, { unique: true })
BankStatementParseCacheSchema.index({ createdAt: 1 }, { expireAfterSeconds: 2 * 60 * 60 })  // TTL: 2h
export default model('BankStatementParseCache', BankStatementParseCacheSchema)
