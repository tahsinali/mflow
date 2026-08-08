// One-off migration: grainRecipe → milledRecipe + enforce the milled ⊕ blend invariant.
//
// Context: a ProductConfig's recipe was historically split as `grainRecipe` (multi-grain milled grist)
// vs `blendRecipe` (assembled blend), written by two independent routes that never cross-cleared. The
// 6 assembly blends ended up carrying BOTH a (vestigial) grainRecipe and a blendRecipe. We rename
// grainRecipe → milledRecipe (so it reads as the complement of blendRecipe) and drop the vestigial
// milled-side data from blends, enforcing: at most one of {rawMaterialId, milledRecipe, blendRecipe}.
//
// MUST run together with the code that reads `milledRecipe` — live code reading the old `grainRecipe`
// breaks the moment the field is renamed. Idempotent: re-running is a no-op.
//
// Uses the raw driver (not the Mongoose model) so the $rename/$unset apply structurally without the
// model's own hooks interfering. Field renames are structural, so this runs across ALL orgs.
import 'dotenv/config'
import mongoose from 'mongoose'
import { connectDB } from './db'

async function main() {
  await connectDB()
  const coll = mongoose.connection.collection('productconfigs')

  const renamed = await coll.updateMany({ grainRecipe: { $exists: true } }, { $rename: { grainRecipe: 'milledRecipe' } })
  const cleaned = await coll.updateMany({ productType: 'blend' }, { $unset: { milledRecipe: '', rawMaterialId: '' } })

  // Verify: no doc carries more than one of {rawMaterialId, milledRecipe, blendRecipe}.
  const violators = await coll.countDocuments({
    $expr: { $gt: [{ $add: [
      { $cond: [{ $gt: [{ $size: { $ifNull: ['$milledRecipe', []] } }, 0] }, 1, 0] },
      { $cond: [{ $gt: [{ $size: { $ifNull: ['$blendRecipe', []] } }, 0] }, 1, 0] },
      { $cond: [{ $ifNull: ['$rawMaterialId', false] }, 1, 0] },
    ] }, 1] },
  })

  console.log(`[recipe-rename] renamed grainRecipe→milledRecipe: ${renamed.modifiedCount}; blends cleaned: ${cleaned.modifiedCount}; invariant violators remaining: ${violators}`)
  if (violators > 0) throw new Error(`${violators} config(s) still violate the milled ⊕ blend invariant — inspect before deploying.`)
  await mongoose.disconnect()
}

main().catch(err => { console.error(err); process.exit(1) })
