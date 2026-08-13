import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    globalSetup: ['./src/test/globalSetup.ts'], // ONE mongod for the whole run (started once here)
    setupFiles: ['./src/test/setup.ts'],        // per-file: mongo mock + point mongoose at that mongod
    include: ['src/**/test-*.ts'],
    fileParallelism: false, // one shared in-memory server; files run sequentially against it
    testTimeout: 20000,     // first run downloads the mongod binary
  },
})
