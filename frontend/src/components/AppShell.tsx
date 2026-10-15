import { useState } from 'react'
import { Outlet } from 'react-router-dom'
import { Menu } from 'lucide-react'
import { useAuth } from '../auth/AuthContext'
import NavDrawer from './NavDrawer'
import Logo from './Logo'
import ThemeToggle from '../ui/ThemeToggle'
import AmbientBlobs from '../ui/AmbientBlobs'
import PunchNudge from '../attendance/PunchNudge'
import NotificationBell from '../notifications/NotificationBell'
import UpkeepBanner from '../notifications/UpkeepBanner'

// Layout wrapper for every protected page: sticky top bar + role-filtered drawer
// + page content via <Outlet/>. Wraps the protected routes as a layout route, so
// pages get the shell without per-page edits.
export default function AppShell() {
  const { user, logout } = useAuth()
  const [drawerOpen, setDrawerOpen] = useState(false)

  return (
    <div className="relative isolate min-h-screen bg-canvas text-ink">
      <AmbientBlobs />
      <header className="sticky top-0 z-30 flex print:hidden items-center justify-between border-b border-line bg-surface px-3 py-2 backdrop-blur-lg">
        <div className="flex items-center gap-3">
          <button
            onClick={() => setDrawerOpen(true)}
            aria-label="Open menu"
            className="rounded-full p-1.5 text-ink-soft hover:bg-surface-alt hover:text-ink"
          >
            <Menu className="h-5 w-5" />
          </button>
          <div className="leading-tight">
            {/* brightness-0 forced the mark black, which disappeared on the dark canvas — invert it
                in dark mode so the logo reads on either ground. */}
            <Logo className="h-5 brightness-0 dark:brightness-0 dark:invert" />
            <p className="font-display text-sm font-bold text-ink">{user?.displayName}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <ThemeToggle />
          <NotificationBell />
          <button onClick={logout} className="text-sm text-ink-faint hover:text-ink-soft">Sign out</button>
        </div>
      </header>

      <NavDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />

      {/* Below the sticky header so it never covers the menu button, above the page so it is the
          first thing read. Renders nothing — and makes no API call at all — for anyone who isn't
          a floor worker, so the rest of the org never pays for it. */}
      {/* print:hidden — printed plans and day sheets carry only the page itself. */}
      <div className="print:hidden">
        <PunchNudge />
        {/* Same placement rule as PunchNudge — renders nothing when there's nothing unseen. */}
        <UpkeepBanner />
      </div>

      <Outlet />
    </div>
  )
}
