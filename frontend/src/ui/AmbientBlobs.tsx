// Two soft blurred colour fields behind glass cards — the system's signature ambient background.
// Place as the first child of a `relative isolate` page wrapper; every other direct child of
// that wrapper needs `relative` (or its own stacking context) to paint above these.
export default function AmbientBlobs() {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
      <div className="absolute -top-36 -right-16 h-[420px] w-[420px] rounded-full bg-blob-a opacity-40 blur-[70px]" />
      <div className="absolute top-64 -left-28 h-[340px] w-[340px] rounded-full bg-blob-b opacity-30 blur-[70px]" />
    </div>
  )
}
