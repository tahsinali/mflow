// Generate and print the Channel Sales AI note for the live org, without needing the page deployed.
// Reads prod rows and writes the same cache document the page would — so this also pre-warms it.
import mongoose from 'mongoose'
import dotenv from 'dotenv'
dotenv.config()
import ChannelSale from './models/ChannelSale'
import { getChannelSalesAnalytics } from './services/channelSalesAnalytics'
import { buildInsightFacts, generateInsights } from './services/channelSalesInsights'

const ORG = 'millstory-bangalore'
const CHANNEL = process.argv[2] ?? 'firstclub'
;(async () => {
  await mongoose.connect(process.env.MONGODB_URI!)
  const analytics = await getChannelSalesAnalytics(ORG, CHANNEL, {})
  const rows = await ChannelSale.find({ orgId: ORG, channel: CHANNEL })
    .select('saleDate channelSku productName city units gmv').lean() as any[]
  const facts = buildInsightFacts(analytics, rows, '')
  if (!facts) { console.log('no data'); await mongoose.disconnect(); return }

  console.log('=== FACTS THE NOTE IS WRITTEN FROM (all computed, none from the model) ===')
  console.log(`window        ${facts.window.from} -> ${facts.window.to} (${facts.window.days} days)`)
  console.log(`totals        ${facts.totals.units.toLocaleString('en-IN')} units, GMV Rs ${Math.round(facts.totals.gmv).toLocaleString('en-IN')}, ${facts.totals.unitsPerDay}/day`)
  console.log(`growth        WoW ${facts.growth.wowPct}% (${facts.growth.wowLabel}) | MoM ${facts.growth.momPct}% (${facts.growth.momLabel})`)
  console.log(`concentration top5 = ${facts.top5UnitsSharePct}% of units, ${facts.products} products`)
  console.log(`cities        ${facts.cities.map(c => `${c.city} ${c.unitsSharePct}%`).join(', ')}`)
  console.log(`cycles        weekend ${facts.cycles.weekendIndex} / weekday ${facts.cycles.weekdayIndex} | month d1-3 ${facts.cycles.monthStart}, d8-21 ${facts.cycles.monthMid}, d22+ ${facts.cycles.monthEnd} (complete months: ${facts.cycles.completeMonths.join(', ')})`)
  console.log('categories    ' + facts.categories.map(c => `${c.category} ${c.unitsSharePct}%`).join(' | '))
  console.log('pack sizes    ' + facts.packSizes.map(p => `${p.size} ${p.unitsSharePct}%`).join(' | '))
  console.log(`no sale 14d   ${facts.noSaleIn14DaysTotal} product(s); relisted ${facts.relistedTotal}`)
  console.log(`wow status    new ${facts.statusCounts.newThisWeek}, back ${facts.statusCounts.resumedThisWeek}, dormant ${facts.statusCounts.dormantThisWeek}`)
  console.log('risers        ' + facts.risers.map(r => `${r.name.slice(0, 40)} ${r.changePct}%`).join(' | '))
  console.log('fallers       ' + facts.fallers.map(r => `${r.name.slice(0, 40)} ${r.changePct}%`).join(' | '))

  const r = await generateInsights(ORG, CHANNEL, '*|*|ALL', facts)
  console.log(`\n=== THE NOTE (${r.fromModel ? 'model' : 'deterministic fallback'}) ===`)
  console.log(r.text)
  await mongoose.disconnect()
})()
