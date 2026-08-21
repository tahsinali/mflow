import { useState } from 'react'
import { Outlet } from 'react-router-dom'
import { Menu } from 'lucide-react'
import { useAuth } from '../auth/AuthContext'
import NavDrawer from './NavDrawer'
import Logo from './Logo'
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
    <div className="min-h-screen bg-gray-50">
      <header className="sticky top-0 z-30 flex items-center justify-between border-b bg-white px-3 py-2">
        <div className="flex items-center gap-3">
          <button
            onClick={() => setDrawerOpen(true)}
            aria-label="Open menu"
            className="rounded p-1.5 text-gray-600 hover:bg-gray-100"
          >
            <Menu className="h-5 w-5" />
          </button>
          <div className="leading-tight">
            <Logo className="h-5 brightness-0" />
            <p className="text-sm font-semibold text-gray-900">{user?.displayName}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <NotificationBell />
          <button onClick={logout} className="text-sm text-gray-400">Sign out</button>
        </div>
      </header>

      <NavDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />

      {/* Below the sticky header so it never covers the menu button, above the page so it is the
          first thing read. Renders nothing — and makes no API call at all — for anyone who isn't
          a floor worker, so the rest of the org never pays for it. */}
      <PunchNudge />
      {/* Same placement rule as PunchNudge — renders nothing when there's nothing unseen. */}
      <UpkeepBanner />

      <Outlet />
    </div>
  )
}
