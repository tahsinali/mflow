import 'dotenv/config'
import { connectDB } from '../db'
import ProductionJob from '../models/ProductionJob'
import Task from '../models/Task'
import SubLot from '../models/SubLot'
import PackTally from '../models/PackTally'
import MillRun from '../models/MillRun'
import PoDraft from '../models/PoDraft'
import Challan from '../models/Challan'
import SystemFlag from '../models/SystemFlag'
import Equipment from '../models/Equipment'
import User from '../models/User'
import ClientSkuMapping from '../models/ClientSkuMapping'
import ProductConfig from '../models/ProductConfig'
import ConfigAuditLog from '../models/ConfigAuditLog'
import StockAdjustment from '../models/StockAdjustment'
import StockFlag from '../models/StockFlag'
import MaterialLedger from '../models/MaterialLedger'
import MaterialPO from '../models/MaterialPO'
import MaterialBom from '../models/MaterialBom'
import PackingMaterial from '../models/PackingMaterial'
import Vendor from '../models/Vendor'
import Driver from '../models/Driver'
import Truck from '../models/Truck'
import Counter from '../models/Counter'
import Organization from '../models/Organization'
import GrnReceipt from '../models/GrnReceipt'

const DEMO_ORG = 'millstory-demo'

// Wipe EVERY org-scoped collection for the demo tenant so a reset returns to a clean baseline
// regardless of what was clicked through during a demo (mill runs, tallies, adjustments, drivers…).
// The demo org is isolated, so deleting by orgId is safe and complete. Keep this exhaustive — a seed
// that writes a collection the purge misses will accumulate across reseeds (the StockAdjustment bug).
export async function purgeDemo() {
  await Promise.all([
    ProductionJob.deleteMany({ orgId: DEMO_ORG }),
    Task.deleteMany({ orgId: DEMO_ORG }),
    SubLot.deleteMany({ orgId: DEMO_ORG }),
    PackTally.deleteMany({ orgId: DEMO_ORG }),
    MillRun.deleteMany({ orgId: DEMO_ORG }),
    PoDraft.deleteMany({ orgId: DEMO_ORG }),
    Challan.deleteMany({ orgId: DEMO_ORG }),
    SystemFlag.deleteMany({ orgId: DEMO_ORG }),
    Equipment.deleteMany({ orgId: DEMO_ORG }),
    User.deleteMany({ orgId: DEMO_ORG }),
    ClientSkuMapping.deleteMany({ orgId: DEMO_ORG }),
    ProductConfig.deleteMany({ orgId: DEMO_ORG }),
    ConfigAuditLog.deleteMany({ orgId: DEMO_ORG }),
    StockAdjustment.deleteMany({ orgId: DEMO_ORG }),
    StockFlag.deleteMany({ orgId: DEMO_ORG }),
    MaterialLedger.deleteMany({ orgId: DEMO_ORG }),
    MaterialPO.deleteMany({ orgId: DEMO_ORG }),
    MaterialBom.deleteMany({ orgId: DEMO_ORG }),
    PackingMaterial.deleteMany({ orgId: DEMO_ORG }),
    Vendor.deleteMany({ orgId: DEMO_ORG }),
    Driver.deleteMany({ orgId: DEMO_ORG }),
    Truck.deleteMany({ orgId: DEMO_ORG }),
    GrnReceipt.deleteMany({ orgId: DEMO_ORG }),
    Counter.deleteMany({ key: /millstory-demo/ }),
    Organization.deleteMany({ slug: DEMO_ORG }),
  ])
}

if (require.main === module) {
  connectDB().then(purgeDemo).then(() => { console.log('Demo org purged.'); process.exit(0) })
    .catch(e => { console.error(e); process.exit(1) })
}
