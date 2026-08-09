import { beforeAll, describe, expect, it } from 'vitest'
import { connectDB } from './db'
import ClientSkuMapping from './models/ClientSkuMapping'
import PoDraft from './models/PoDraft'
import ProductionJob from './models/ProductionJob'
import { as, makeOrg, makePoDraft } from './test/http'

// L2 contract for the editable-table / manual-entry workflow (Phase 2): create an empty draft, add and
// edit lines (raw qty/SKU + mapping), confirm the SKU inline, then Create through the same gate. Plus
// the guards: empty draft can't create, and structural edits are refused on a joined multi-PO run.

const ORG = 'org-po-edit'
const pm = { roles: ['plant_manager'], orgId: ORG, uid: 'uid-pm' }

beforeAll(async () => { await connectDB(); await makeOrg(ORG) })

describe('PO manual entry + editable table', () => {
  it('creates an empty manual draft, adds a line, confirms it inline, and Creates a job', async () => {
    const created = await as(pm).post('/api/po/manual').send({ clientName: 'Moksh', clientGstin: 'GMK', poNumber: 'M-100' })
    expect(created.status).toBe(200)
    const id = created.body._id
    expect(created.body.source).toBe('manual')
    expect(created.body.lines).toHaveLength(0)

    // add a line (starts unconfirmed → gate would block)
    const added = await as(pm).post(`/api/po/${id}/line`).send({ clientSku: 'ATTA-1KG', description: 'Sharbati Atta 1kg', qty: 12 })
    expect(added.status).toBe(200)
    expect(added.body.lines).toHaveLength(1)
    expect(added.body.sourcePos[0].lines).toHaveLength(1)

    // edit + confirm the line inline (sets mapping fields + qty)
    const edited = await as(pm).patch(`/api/po/${id}/line/0`).send({ qty: 15, grainVariety: 'sharbati', productLabel: 'Sharbati Atta', packSizeGrams: 1000, productionMode: 'in_house', packForm: 'pouch' })
    expect(edited.status).toBe(200)
    expect(edited.body.lines[0].qty).toBe(15)
    expect(edited.body.sourcePos[0].lines[0].qty).toBe(15)           // mirrored to the member PO
    const map = await ClientSkuMapping.findOne({ orgId: ORG, clientSku: 'ATTA-1KG' }).lean() as any
    expect(map.status).toBe('confirmed')

    // set a date, then Create
    await as(pm).patch(`/api/po/${id}`).send({ dispatchTargetDate: '2026-08-20' })
    const res = await as(pm).post(`/api/po/${id}/create`)
    expect(res.status).toBe(200)
    expect(res.body.created).toBe(1)
    expect(await ProductionJob.countDocuments({ orgId: ORG, clientSku: 'ATTA-1KG' })).toBe(1)
  })

  it('refuses to Create an empty draft (no_lines)', async () => {
    const created = await as(pm).post('/api/po/manual').send({ clientName: 'Empty' })
    await as(pm).patch(`/api/po/${created.body._id}`).send({ dispatchTargetDate: '2026-08-20' })
    const res = await as(pm).post(`/api/po/${created.body._id}/create`)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('no_lines')
  })

  it('removes a line', async () => {
    const created = await as(pm).post('/api/po/manual').send({ clientName: 'Moksh', clientGstin: 'GMK' })
    const id = created.body._id
    await as(pm).post(`/api/po/${id}/line`).send({ clientSku: 'A', qty: 1 })
    await as(pm).post(`/api/po/${id}/line`).send({ clientSku: 'B', qty: 2 })
    const del = await as(pm).delete(`/api/po/${id}/line/0`)
    expect(del.status).toBe(200)
    expect(del.body.lines.map((l: any) => l.clientSku)).toEqual(['B'])
    expect(del.body.sourcePos[0].lines.map((l: any) => l.clientSku)).toEqual(['B'])
  })

  it('edits the header (PO number + client) on a review draft', async () => {
    const created = await as(pm).post('/api/po/manual').send({})
    const res = await as(pm).patch(`/api/po/${created.body._id}`).send({ poNumber: 'PO-XYZ', clientName: 'NOICE', clientGstin: 'GN1' })
    expect(res.status).toBe(200)
    const draft = await PoDraft.findById(created.body._id).lean() as any
    expect(draft.poNumber).toBe('PO-XYZ')
    expect(draft.clientName).toBe('NOICE')
    expect(draft.sourcePos[0].poNumber).toBe('PO-XYZ')
    expect(draft.sourcePos[0].clientGstin).toBe('GN1')
  })

  it('refuses structural line edits on a joined multi-PO run (409)', async () => {
    const draft = await makePoDraft(ORG, {
      clientGstin: 'G1', poNumber: 'A + B', dispatchTargetDate: new Date(),
      sourcePos: [
        { poNumber: 'A', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 3 }] },
        { poNumber: 'B', clientGstin: 'G1', lines: [{ clientSku: 'S1', qty: 2 }] },
      ],
      lines: [{ clientSku: 'S1', qty: 5, grainVariety: 'ragi', productLabel: 'Ragi', packSizeGrams: 1000, packForm: 'pouch', productionMode: 'in_house' }],
    })
    const res = await as(pm).patch(`/api/po/${draft._id}/line/0`).send({ qty: 99 })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('multi_po_structural_edit')
    // but a mapping-only edit on the same multi-PO line still works
    const ok = await as(pm).patch(`/api/po/${draft._id}/line/0`).send({ productLabel: 'Ragi Atta' })
    expect(ok.status).toBe(200)
  })
})
