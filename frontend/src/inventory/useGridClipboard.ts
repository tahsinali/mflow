import { useCallback, useRef, useState } from 'react'

// A value a spreadsheet would run as a formula (= + - @ first) is copied with a leading ' so Excel / Sheets show it as
// text — the same guard as Download CSV; pasting it back here drops the ' again.
const FORMULA_START = /^[=+\-@]/
const guard = (v: string) => (FORMULA_START.test(v) ? `'${v}` : v)
const unguard = (v: string) => (v.startsWith("'") && FORMULA_START.test(v.slice(1)) ? v.slice(1) : v)

// Spreadsheet clipboard for the grids (Tahsin 2026-11-04): select a block (click a cell, shift-click another), then
// Ctrl/⌘ C copies it as tab-separated text (pastes straight into Excel / Sheets), X cuts it (copies, then clears what
// can be cleared), V pastes — a block from Excel / Sheets lands from the top-left selected cell; one value pasted
// over a selected block fills it. Up / Down move between rows like a spreadsheet. A single cell with some of its text
// selected keeps the browser's own copy / paste, so editing inside a cell works as always.
// The grid supplies what a cell shows (read), whether it can take a value (editable) and how to apply values (write).

export interface CellPos { r: number; c: number }
export interface Range { r0: number; c0: number; r1: number; c1: number }
export interface PasteCell { r: number; c: number; raw: string }

const norm = (a: CellPos, b: CellPos): Range => ({ r0: Math.min(a.r, b.r), c0: Math.min(a.c, b.c), r1: Math.max(a.r, b.r), c1: Math.max(a.c, b.c) })

/** Tab-separated text (Excel / Sheets clipboard) → rows of cells. A trailing newline is not an extra row. */
export function parseTsv(text: string): string[][] {
  const t = text.replace(/\r\n?/g, '\n').replace(/\n$/, '')
  return t.split('\n').map(line => line.split('\t').map(unguard))
}

// grow: a pasted block may run past the last row (the grid adds rows for it — recipes); else it is cut off there.
// write gets the selection's top-left too, so a grid can tell which group the paste started in.
export function useGridClipboard({ rows, cols, read, editable, write, grow = false }: {
  rows: number; cols: number
  read: (r: number, c: number) => string
  editable: (r: number, c: number) => boolean
  write: (cells: PasteCell[], how: 'paste' | 'cut', origin: CellPos) => void | Promise<void>
  grow?: boolean
}) {
  const [anchor, setAnchor] = useState<CellPos | null>(null)
  const [focus, setFocus] = useState<CellPos | null>(null)
  const [resetKey, setResetKey] = useState(0)          // bumped before a grid write: cells drop a half-typed draft
  const box = useRef<HTMLDivElement>(null)

  const range: Range | null = anchor && focus ? norm(anchor, focus) : null
  const multi = !!range && (range.r0 !== range.r1 || range.c0 !== range.c1)
  const inRange = useCallback((r: number, c: number) => !!range && r >= range.r0 && r <= range.r1 && c >= range.c0 && c <= range.c1, [range])

  const cellAt = (r: number, c: number) => box.current?.querySelector<HTMLElement>(`[data-cell="${r}:${c}"] input, [data-cell="${r}:${c}"] select`) ?? null

  /** On a cell: a plain click selects it; shift-click stretches the block from the first one. */
  const cellProps = (r: number, c: number) => ({
    'data-cell': `${r}:${c}`,
    onMouseDown: (e: React.MouseEvent) => {
      if (e.shiftKey && anchor) { e.preventDefault(); setFocus({ r, c }) }
    },
    onFocusCapture: () => { if (!(focus && focus.r === r && focus.c === c && multi)) { setAnchor({ r, c }); setFocus({ r, c }) } },
  })

  // A single cell whose text is partly selected in its input: leave copy / cut / paste to the browser.
  const nativeText = (target: EventTarget | null) => {
    const el = target as HTMLInputElement | null
    return !multi && el?.tagName === 'INPUT' && el.selectionStart !== el.selectionEnd
  }

  const blockText = (rg: Range) => {
    const out: string[] = []
    for (let r = rg.r0; r <= rg.r1; r++) {
      const line: string[] = []
      for (let c = rg.c0; c <= rg.c1; c++) line.push(guard(read(r, c).replace(/[\t\n\r]/g, ' ')))
      out.push(line.join('\t'))
    }
    return out.join('\n')
  }

  const onCopy = (e: React.ClipboardEvent) => {
    if (!range || nativeText(e.target)) return
    e.preventDefault()
    e.clipboardData.setData('text/plain', blockText(range))
  }
  const onCut = (e: React.ClipboardEvent) => {
    if (!range || nativeText(e.target)) return
    e.preventDefault()
    e.clipboardData.setData('text/plain', blockText(range))
    const cells: PasteCell[] = []
    for (let r = range.r0; r <= range.r1; r++) for (let c = range.c0; c <= range.c1; c++) if (editable(r, c)) cells.push({ r, c, raw: '' })
    setResetKey(k => k + 1)
    void write(cells, 'cut', { r: range.r0, c: range.c0 })
  }
  const onPaste = (e: React.ClipboardEvent) => {
    if (!range) return
    const text = e.clipboardData.getData('text/plain')
    const block = parseTsv(text)
    const one = block.length === 1 && block[0].length === 1
    // One value into one text cell: the browser pastes into the box (and the cell saves as typed text does).
    if (one && !multi && (e.target as HTMLElement).tagName === 'INPUT') return
    e.preventDefault()
    const cells: PasteCell[] = []
    if (one) {
      for (let r = range.r0; r <= range.r1; r++) for (let c = range.c0; c <= range.c1; c++) if (editable(r, c)) cells.push({ r, c, raw: block[0][0] })
    } else {
      block.forEach((line, i) => line.forEach((raw, j) => {
        const r = range.r0 + i, c = range.c0 + j
        if ((grow || r < rows) && c < cols && editable(Math.min(r, rows - 1), c)) cells.push({ r, c, raw })
      }))
      setFocus({ r: Math.min(rows - 1, range.r0 + block.length - 1), c: Math.min(cols - 1, range.c0 + Math.max(...block.map(l => l.length)) - 1) })
    }
    if (!cells.length) return
    setResetKey(k => k + 1)
    void write(cells, 'paste', { r: range.r0, c: range.c0 })
  }
  // Up / Down: the cell above / below (a typed value saves as it leaves). Selects keep their arrows.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || (e.target as HTMLElement).tagName !== 'INPUT' || !focus) return
    const r = focus.r + (e.key === 'ArrowDown' ? 1 : -1)
    if (r < 0 || r >= rows) return
    const next = cellAt(r, focus.c)
    if (!next) return
    e.preventDefault()
    next.focus()
  }

  return { box, range, multi, inRange, cellProps, resetKey, handlers: { onCopy, onCut, onPaste, onKeyDown } }
}
