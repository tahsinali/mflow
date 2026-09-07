// Dev-only: copy the live org's ChannelSale rows into the local dev DB so UI verification runs
// against realistic data (multiple months ⇒ real WoW/MoM values AND real nulls). Read-only on prod.
import mongoose from 'mongoose'
import dotenv from 'dotenv'
dotenv.config()

const ORG = 'millstory-bangalore'
;(async () => {
  const prodUri = process.env.MONGODB_URI!
  const devUri = prodUri.replace('/mflow?', '/mflow_dev?')
  if (devUri === prodUri) throw new Error('refusing: could not derive a distinct dev URI')

  const prod = await mongoose.createConnection(prodUri).asPromise()
  const rows = await prod.collection('channelsales').find({ orgId: ORG }).toArray()
  console.log(`read ${rows.length} rows from prod`)
  await prod.close()

  const dev = await mongoose.createConnection(devUri).asPromise()
  if (!/\/mflow_dev(\?|$)/.test(dev.name ? devUri : '')) { /* name check below */ }
  console.log('writing into db:', dev.name)
  if (dev.name !== 'mflow_dev') throw new Error(`refusing to write to ${dev.name}`)
  await dev.collection('channelsales').deleteMany({ orgId: ORG })
  if (rows.length) await dev.collection('channelsales').insertMany(rows)
  console.log(`wrote ${rows.length} rows to dev`)
  await dev.close()
})()
