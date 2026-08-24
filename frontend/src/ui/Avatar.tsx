function initials(name: string): string {
  return name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase()
}

export default function Avatar({ name, className = '' }: { name: string; className?: string }) {
  return (
    <span
      className={`inline-flex h-[22px] w-[22px] flex-none items-center justify-center rounded-full bg-accent-soft font-display text-[9.5px] font-extrabold text-accent-ink ${className}`}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  )
}
