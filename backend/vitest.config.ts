import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/test-*.ts'],
    fileParallelism: false, // shared single in-memory connection
    testTimeout: 20000,     // first run downloads the mongod binary
  },
})
