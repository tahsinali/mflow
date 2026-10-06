// Minimal typing for the slice of archiver@5 we use (credit-note export zip). archiver is already in the tree
// via exceljs; declaring it directly rather than adding @types/archiver keeps the lockfile untouched.
declare module 'archiver' {
  import type { Readable } from 'stream'
  interface Archiver extends Readable {
    append(source: Buffer | string, data: { name: string; date?: Date }): this
    finalize(): Promise<void>
  }
  function archiver(format: 'zip', options?: { zlib?: { level?: number } }): Archiver
  export = archiver
}
