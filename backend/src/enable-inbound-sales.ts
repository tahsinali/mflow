// One-off: switch on inbound channel-sales email for the live org.
import mongoose from 'mongoose'
import dotenv from 'dotenv'
dotenv.config()
import Organization from './models/Organization'

const ORG = 'millstory-bangalore'
const ADDRESS = 'sales-millstory@nexaawiot.resend.app'
// Tahsin forwards the backlog; FirstClub's own domain covers a future auto-forward landing directly.
const SENDERS = ['tahsin@millstory.in', 'shobhit@millstory.in', '@firstclub.co.in']

;(async () => {
  await mongoose.connect(process.env.MONGODB_URI!)
  const before = await Organization.findOne({ slug: ORG }).select('settings.inboundSales').lean() as any
  console.log('before:', JSON.stringify(before?.settings?.inboundSales ?? null))
  await Organization.updateOne({ slug: ORG }, {
    $set: {
      'settings.inboundSales.enabled': true,
      'settings.inboundSales.address': ADDRESS,
      'settings.inboundSales.allowedSenders': SENDERS,
      'settings.inboundSales.channel': 'firstclub',
    },
  })
  const after = await Organization.findOne({ slug: ORG }).select('settings.inboundSales').lean() as any
  console.log('after: ', JSON.stringify(after?.settings?.inboundSales))
  await mongoose.disconnect()
})()
