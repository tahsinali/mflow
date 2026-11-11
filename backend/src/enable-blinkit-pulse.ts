// One-off: switch on the daily Blinkit sales pulse for the live org. Dry run unless --apply.
//   MONGODB_DB=mflow npx ts-node src/enable-blinkit-pulse.ts [--apply]
// The OTP address is on the same Resend receiving domain as the sales inbox; the Gmail filter that
// forwards Blinkit's OTP email to it is set up by hand (see services/inboundBlinkitOtp.ts).
import mongoose from 'mongoose'
import dotenv from 'dotenv'
dotenv.config()
import Organization from './models/Organization'

const ORG = 'millstory-bangalore'
const SETTINGS = {
  enabled: true,
  loginEmail: 'shobhit@millstory.in',
  otpAddress: 'blinkit-otp-millstory@nexaawiot.resend.app',
  // Gmail auto-forwarding keeps the original From, so this is Blinkit's sender — not the forwarder.
  otpSenders: ['@blinkit.com', '@grofers.com', '@partnersbiz.com', '@zomato.com', '@eternal.com'],
  recipients: ['shobhit@millstory.in'],
  // Off until Blinkit's stock report covers the gourmet dark stores (owner, 2026-11-11).
  stockAlerts: false,
}

;(async () => {
  const apply = process.argv.includes('--apply')
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: process.env.MONGODB_DB })
  const before = await Organization.findOne({ slug: ORG }).select('settings.blinkitPulse').lean() as any
  if (!before) throw new Error(`no org ${ORG} in ${process.env.MONGODB_DB}`)
  console.log('db:', process.env.MONGODB_DB)
  console.log('before:', JSON.stringify(before.settings?.blinkitPulse ?? null))
  console.log('after: ', JSON.stringify(SETTINGS))
  if (apply) {
    await Organization.updateOne({ slug: ORG }, { $set: { 'settings.blinkitPulse': SETTINGS } })
    console.log('applied')
  } else console.log('dry run — pass --apply to write')
  await mongoose.disconnect()
})()
