import mongoose from 'mongoose'
import dotenv from 'dotenv'
dotenv.config()
import ChannelSale from './models/ChannelSale'
const ORG = 'millstory-bangalore'
const iso = (d: Date) => new Date(d).toISOString().slice(0, 10)
;(async () => {
  await mongoose.connect(process.env.MONGODB_URI!)
  const rows = await ChannelSale.find({ orgId: ORG, channel: 'firstclub' }).select('saleDate productName units').lean() as any[]
  const targets = ['Singadha', 'Kuttu', 'Rajgira', 'Sabudana', 'Sprouted Ragi', 'Makhana', 'Khapli atta 400', 'Khapli (Emmer', 'Banana Millet Pancake', 'Vanilla Multigrain Pancake', 'High Protein Pancake Mix - Banana', 'High Protein Pancake Mix - Vanilla']
  for (const t of targets) {
    const sel = rows.filter(r => r.productName.includes(t))
    if (!sel.length) { console.log(`${t.padEnd(34)} NO ROWS`); continue }
    const byM = new Map<string, number>()
    for (const r of sel) { const m = iso(r.saleDate).slice(0, 7); byM.set(m, (byM.get(m) ?? 0) + r.units) }
    const months = ['2026-06', '2026-07', '2026-08', '2026-09']
    const line = months.map(m => String(byM.get(m) ?? 0).padStart(6)).join('')
    console.log(`${t.padEnd(34)}${line}   total ${sel.reduce((s, r) => s + r.units, 0)}`)
  }
  console.log(`\n${''.padEnd(34)}   Jun   Jul   Aug   Sep(6d)`)
  await mongoose.disconnect()
})()
