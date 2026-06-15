import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'
import Equipment from './models/Equipment'

async function seed() {
  await connectDB()
  const ORG_ID = 'millstory-bangalore'

  await Organization.findOneAndUpdate(
    { slug: ORG_ID },
    {
      name: 'MillStory Bangalore',
      slug: ORG_ID,
      type: 'platform_admin',
      productCategories: ['flour', 'spice', 'mix'],
      settings: {
        drumVolumeLitres: 50,
        weeklyMaintenanceDay: 'sunday',
        poEmailAddress: 'ops-po@millstory.in',
      }
    },
    { upsert: true, new: true }
  )
  console.log('Org created')

  const mills = Array.from({ length: 10 }, (_, i) => ({
    orgId: ORG_ID,
    name: `Mill ${i + 1}`,
    machineNumber: i + 1,
    type: 'stone_mill' as const,
    stoneType: 'natural_granite' as const,
    manufacturer: 'Millstory Custom',
  }))

  for (const m of mills) {
    await Equipment.findOneAndUpdate(
      { orgId: m.orgId, machineNumber: m.machineNumber },
      m,
      { upsert: true }
    )
  }
  console.log('Equipment seeded')
  process.exit(0)
}

seed()
