// Two soft blurred colour fields — the system's signature ambient background, rendered ONCE by
// AppShell so every page shares the same ground (it used to sit on SO Dispatch alone, which made
// that one page look like a different app).
//
// `fixed`, not `absolute`: the blobs are the window's backdrop, so they stay put while the page
// scrolls instead of sliding away and leaving a flat canvas below the fold. Opacity is kept low —
// this sits behind dense operational tables and must never compete with them for attention.
export default function AmbientBlobs() {
  return (
    <div aria-hidden="true" className="pointer-events-none fixed inset-0 -z-10 overflow-hidden print:hidden">
      <div className="absolute -top-36 -right-16 h-[420px] w-[420px] rounded-full bg-blob-a opacity-30 blur-[70px]" />
      <div className="absolute top-64 -left-28 h-[340px] w-[340px] rounded-full bg-blob-b opacity-25 blur-[70px]" />
    </div>
  )
}
