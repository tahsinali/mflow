import logoUrl from '../assets/millstory.svg'

// Bundled MillStory logo. A future org.branding.logoUrl can override `src`.
export default function Logo({ className = 'h-8' }: { className?: string }) {
  return <img src={logoUrl} alt="MillStory" className={className} />
}
