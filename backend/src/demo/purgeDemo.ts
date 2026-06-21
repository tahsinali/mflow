import 'dotenv/config'
import { connectDB } from '../db'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import PoDraft from '../models/PoDraft'
import Challan from '../models/Challan'
import SystemFlag from '../models/SystemFlag'
import Equipment from '../models/Equipment'
import User from '../models/User'
import ClientSkuMapping from '../models/ClientSkuMapping'
import ProductConfig from '../models/ProductConfig'
import Organization from '../models/Organization'
import Counter from '../models/Counter'

const DEMO_ORG = 'millstory-demo'

export async function purgeDemo() {
  await Promise.all([
    ProductionJob.deleteMany({ orgId: DEMO_ORG }),
    Task.deleteMany({ orgId: DEMO_ORG }),
    PoDraft.deleteMany({ orgId: DEMO_ORG }),
    Challan.deleteMany({ orgId: DEMO_ORG }),
    SystemFlag.deleteMany({ orgId: DEMO_ORG }),
    Equipment.deleteMany({ orgId: DEMO_ORG }),
    User.deleteMany({ orgId: DEMO_ORG }),
    ClientSkuMapping.deleteMany({ orgId: DEMO_ORG }),
    ProductConfig.deleteMany({ orgId: DEMO_ORG }),
    Counter.deleteMany({ key: /millstory-demo/ }),
    Organization.deleteMany({ slug: DEMO_ORG }),
  ])
}

if (require.main === module) {
  connectDB().then(purgeDemo).then(() => { console.log('Demo org purged.'); process.exit(0) })
    .catch(e => { console.error(e); process.exit(1) })
}
