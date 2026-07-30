export interface MisChannelInput {
  channel: string; clientName: string; netRevenue: number
  rawMaterialCost: number; packingCost: number; units: number; channelDirectCost: number
}
export interface MisInputs { channels: MisChannelInput[]; labourPool: number; overheadTotal: number }
export interface MisLine {
  channel: string; clientName: string
  netRevenue: number; rawMaterial: number; packing: number; labour: number
  cm1: number; channelDirect: number; cm2: number; overhead: number; ebitda: number
  cm1Pct: number; cm2Pct: number; ebitdaPct: number
}
export interface MisReport { channels: MisLine[]; company: MisLine }

const r0 = (n: number) => Math.round(n)
const pct = (v: number, rev: number) => (rev > 0 ? (v / rev) * 100 : 0)

export function computeMis(inp: MisInputs): MisReport {
  const totalUnits = inp.channels.reduce((s, c) => s + c.units, 0)
  const totalRev = inp.channels.reduce((s, c) => s + c.netRevenue, 0)

  const channels: MisLine[] = inp.channels.map(c => {
    const labour = totalUnits > 0 ? inp.labourPool * (c.units / totalUnits) : 0
    const overhead = totalRev > 0 ? inp.overheadTotal * (c.netRevenue / totalRev) : 0
    const cm1 = c.netRevenue - c.rawMaterialCost - c.packingCost - labour
    const cm2 = cm1 - c.channelDirectCost
    const ebitda = cm2 - overhead
    return {
      channel: c.channel, clientName: c.clientName,
      netRevenue: r0(c.netRevenue), rawMaterial: r0(c.rawMaterialCost), packing: r0(c.packingCost),
      labour: r0(labour), cm1: r0(cm1), channelDirect: r0(c.channelDirectCost), cm2: r0(cm2),
      overhead: r0(overhead), ebitda: r0(ebitda),
      cm1Pct: pct(cm1, c.netRevenue), cm2Pct: pct(cm2, c.netRevenue), ebitdaPct: pct(ebitda, c.netRevenue),
    }
  })

  const sum = (f: (c: MisChannelInput) => number) => inp.channels.reduce((s, c) => s + f(c), 0)
  const cRev = totalRev
  const cRaw = sum(c => c.rawMaterialCost), cPack = sum(c => c.packingCost), cDirect = sum(c => c.channelDirectCost)
  const cCm1 = cRev - cRaw - cPack - inp.labourPool
  const cCm2 = cCm1 - cDirect
  const cEbitda = cCm2 - inp.overheadTotal
  const company: MisLine = {
    channel: '__company__', clientName: 'All channels',
    netRevenue: r0(cRev), rawMaterial: r0(cRaw), packing: r0(cPack), labour: r0(inp.labourPool),
    cm1: r0(cCm1), channelDirect: r0(cDirect), cm2: r0(cCm2), overhead: r0(inp.overheadTotal), ebitda: r0(cEbitda),
    cm1Pct: pct(cCm1, cRev), cm2Pct: pct(cCm2, cRev), ebitdaPct: pct(cEbitda, cRev),
  }
  return { channels, company }
}
