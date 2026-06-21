import { test } from 'vitest'
import assert from 'assert'
import { assertNotProdUri } from './db'

test('db-guard: rejects production URIs under NODE_ENV=test', () => {
  // Guard must reject Atlas/prod URIs when running under test.
  process.env.NODE_ENV = 'test'

  assert.throws(() => assertNotProdUri('mongodb+srv://u:p@mflow.3nrxnbl.mongodb.net/db'),
    /refusing to connect to a production database/, 'srv + prod host rejected')
  assert.throws(() => assertNotProdUri('mongodb+srv://u:p@anything.mongodb.net/db'),
    /refusing/, 'any srv scheme rejected under test')
  assert.doesNotThrow(() => assertNotProdUri('mongodb://127.0.0.1:55001/test'),
    'local in-memory URI allowed')
})
