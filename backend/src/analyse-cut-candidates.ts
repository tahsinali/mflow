import mongoose from 'mongoose'
import dotenv from 'dotenv'
dotenv.config()
import ChannelSale from './models/ChannelSale'
const ORG = 'millstory-bangalore'
const DAY = 86400000
const iso = (d: Date) => new Date(d).toISOString().slice(0, 10)
const short = (s: string) => s.replace(/^Mill Story\s+(Mill Story\s+)?/i, '').replace(/Stone Grounded |Stone-Ground(ed)? /i, '').trim()
;(async () => {
  await mongoose.connect(process.env.MONGODB_URI!)
  const rows = await ChannelSale.find({ orgId: ORG, channel: 'firstclub' })
    .select('saleDate productName units gmv city').lean() as any[]
  const maxTs = Math.max(...rows.map(r => new Date(r.saleDate).getTime()))
  const cut14 = maxTs - 13 * DAY          // inclusive 14-day window
  const cut28 = maxTs - 27 * DAY
  console.log(`data to ${iso(new Date(maxTs))}; recent = ${iso(new Date(cut14))}..${iso(new Date(maxTs))}, prior = ${iso(new Date(cut28))}..${iso(new Date(cut14 - DAY))}\n`)

  type Agg = { u14: number; g14: number; u28: number; days: Set<string>; cities: Set<string>; lifetimeU: number; lifetimeG: number }
  const m = new Map<string, Agg>()
  for (const r of rows) {
    const t = new Date(r.saleDate).getTime()
    let a = m.get(r.productName)
    if (!a) { a = { u14: 0, g14: 0, u28: 0, days: new Set(), cities: new Set(), lifetimeU: 0, lifetimeG: 0 }; m.set(r.productName, a) }
    a.lifetimeU += r.units; a.lifetimeG += r.gmv
    if (t >= cut14) { a.u14 += r.units; a.g14 += r.gmv; a.days.add(iso(r.saleDate)); a.cities.add(r.city) }
    else if (t >= cut28) { a.u28 += r.units }
  }
  const totalU14 = [...m.values()].reduce((s, a) => s + a.u14, 0)
  const totalG14 = [...m.values()].reduce((s, a) => s + a.g14, 0)
  const active = [...m.entries()].filter(([, a]) => a.u14 > 0)
  console.log(`${m.size} products total; ${active.length} ACTIVE in last 14 days; ${m.size - active.length} already paused (excluded)\n`)

  const rank = active.map(([name, a]) => {
    const perDay = a.u14 / 14
    const priorPerDay = a.u28 / 14
    const trend = priorPerDay > 0 ? (perDay - priorPerDay) / priorPerDay * 100 : null
    return {
      name: short(name), perDay, u14: a.u14, g14: a.g14,
      uShare: a.u14 / totalU14 * 100, gShare: a.g14 / totalG14 * 100,
      trend, activeDays: a.days.size, cities: [...a.cities].join('+'),
      price: a.u14 ? a.g14 / a.u14 : 0,
    }
  }).sort((x, y) => x.perDay - y.perDay)

  console.log('ACTIVE PRODUCTS, slowest first (last 14 days)')
  console.log('  units/day   u14   GMV14      %units  %GMV   trend    sold-on  cities  price')
  for (const r of rank) {
    console.log(
      `  ${r.perDay.toFixed(1).padStart(7)}  ${String(r.u14).padStart(5)}  ${('₹' + Math.round(r.g14).toLocaleString('en-IN')).padStart(9)}  ` +
      `${r.uShare.toFixed(1).padStart(5)}% ${r.gShare.toFixed(1).padStart(5)}%  ` +
      `${(r.trend === null ? '  new' : (r.trend > 0 ? '+' : '') + r.trend.toFixed(0) + '%').padStart(6)}  ` +
      `${String(r.activeDays).padStart(3)}/14  ${r.cities.padEnd(7)} ₹${Math.round(r.price)}   ${r.name}`)
  }
  const bottom = rank.slice(0, 10)
  console.log(`\nBottom 10 by velocity together = ${bottom.reduce((s, r) => s + r.u14, 0)} units ` +
    `(${bottom.reduce((s, r) => s + r.uShare, 0).toFixed(1)}% of units, ${bottom.reduce((s, r) => s + r.gShare, 0).toFixed(1)}% of GMV)`)
  await mongoose.disconnect()
})()
