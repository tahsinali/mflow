import { useNavigate, useLocation } from 'react-router-dom'
import { X, LogOut } from 'lucide-react'
import { useAuth } from '../auth/AuthContext'
import { NAV_ITEMS, SECTION_ORDER } from '../nav/navItems'
import Logo from './Logo'

interface NavDrawerProps {
  open: boolean
  onClose: () => void
}

// Slide-out drawer + dimmed overlay. Renders only sections/items where the
// item's roles intersect the user's roles. Closes on item click and overlay tap.
export default function NavDrawer({ open, onClose }: NavDrawerProps) {
  const { user, logout } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()

  const roles = user?.roles ?? []
  const visible = NAV_ITEMS.filter(item => item.roles.some(r => roles.includes(r)))

  const go = (path: string) => {
    onClose()
    navigate(path)
  }

  return (
    <>
      {/* Overlay */}
      <div
        className={`fixed inset-0 z-40 bg-black/40 transition-opacity duration-200 ${
          open ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Drawer */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 flex w-72 max-w-[80%] flex-col bg-white shadow-xl transition-transform duration-200 ${
          open ? 'translate-x-0' : '-translate-x-full'
        }`}
        role="navigation"
        aria-label="Main menu"
      >
        <div className="flex items-center justify-between border-b px-4 py-3">
          <Logo className="h-6 brightness-0" />
          <button onClick={onClose} aria-label="Close menu" className="rounded p-1 text-gray-500 hover:bg-gray-100">
            <X className="h-5 w-5" />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto py-2">
          {SECTION_ORDER.map(section => {
            const items = visible.filter(i => i.section === section)
            if (items.length === 0) return null
            return (
              <div key={section} className="mb-1">
                <p className="px-4 pb-1 pt-3 text-[11px] font-bold uppercase tracking-wide text-gray-400">
                  {section}
                </p>
                {items.map(item => {
                  const Icon = item.icon
                  const active = location.pathname === item.path
                  return (
                    <button
                      key={item.path}
                      onClick={() => go(item.path)}
                      className={`flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm ${
                        active ? 'bg-blue-50 font-semibold text-blue-700' : 'text-gray-700 hover:bg-gray-50'
                      }`}
                    >
                      <Icon className="h-5 w-5 shrink-0" />
                      {item.label}
                    </button>
                  )
                })}
              </div>
            )
          })}
        </nav>

        <div className="border-t px-2 py-2">
          <button
            onClick={() => { onClose(); logout() }}
            className="flex w-full items-center gap-3 rounded px-2 py-2.5 text-left text-sm text-gray-600 hover:bg-gray-50"
          >
            <LogOut className="h-5 w-5 shrink-0" />
            Sign out
          </button>
        </div>
      </aside>
    </>
  )
}
