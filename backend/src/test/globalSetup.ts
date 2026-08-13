import { MongoMemoryServer } from 'mongodb-memory-server'

// vitest passes the globalSetup context with a typed `provide`; we only use that one method, so type it
// inline (the exported context type name has churned across vitest majors — this keeps us version-proof).
type ProvideCtx = { provide: <K extends keyof import('vitest').ProvidedContext>(key: K, value: import('vitest').ProvidedContext[K]) => void }

// ONE in-memory MongoDB for the ENTIRE test run. vitest runs globalSetup a single time in the main
// process before any test file loads; the per-file setup (src/test/setup.ts) reads the URI back via
// inject(). Previously each of the ~290 test files booted + stopped its OWN mongod in a per-file
// beforeAll (setupFiles runs once per file) — that boot/teardown, not the assertions, was ~all of the
// suite's ~13-minute wall time. Sharing one server collapses ~290 boots into one.
let mongod: MongoMemoryServer

export async function setup({ provide }: ProvideCtx) {
  mongod = await MongoMemoryServer.create()
  provide('mongoUri', mongod.getUri())
}

export async function teardown() {
  await mongod?.stop()
}

// Type the provided value so inject('mongoUri') is checked.
declare module 'vitest' {
  export interface ProvidedContext {
    mongoUri: string
  }
}
