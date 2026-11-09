import { useEffect, useState } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { X, LogOut, KeyRound, ChevronDown, ChevronRight } from 'lucide-react'
import { useAuth } from '../auth/AuthContext'
import { NAV, isGroup, type NavItem, type NavGroup } from '../nav/navItems'
import { useComplianceBadge } from '../compliance/useComplianceBadge'
import Logo from './Logo'

interface NavDrawerProps {
  open: boolean
  onClose: () => void
}

// Copy the expanded map with every top-level `section:*` key removed (nested
// group keys kept). Used to enforce single-open accordion behaviour for sections.
function withoutSections(state: Record<string, boolean>): Record<string, boolean> {
  const next: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(state)) {
    if (!k.startsWith('section:')) next[k] = v
  }
  return next
}

// The CA's view-only login reads as accountant, but its menu is just the books — no to-dos, punch-in or
// upkeep queues, and no Cash Flow Statement or Profit Contribution (Shobhit, 2026-11-02).
const READ_ONLY_PATHS = ['/accounts', '/bank-statements', '/payments', '/b2b-billing', '/credit-notes', '/reimbursements', '/expenses', '/reports/mis', '/materials-analytics']

// Slide-out drawer + dimmed overlay. Top-level sections collapse/expand, as do
// nested material groups. Only entries whose roles intersect the user's roles
// show. The section (and group) holding the current route auto-expands. Closes
// on item click and overlay tap.
export default function NavDrawer({ open, onClose }: NavDrawerProps) {
  const { user, logout } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const badge = useComplianceBadge()

  const roles = user?.roles ?? []
  const canSee = (item: NavItem) => item.roles.some(r => roles.includes(r)) &&
    (!user?.readOnly || READ_ONLY_PATHS.includes(item.path))

  // section name (as `section:<name>`) or group label -> expanded?
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})

  // Auto-expand the section (and any nested group) holding the active route.
  // Accordion: opening the active section closes any other open section.
  useEffect(() => {
    for (const { section, entries } of NAV) {
      const sectionKey = `section:${section}`
      for (const entry of entries) {
        const match = isGroup(entry)
          ? entry.children.some(c => c.path === location.pathname)
          : entry.path === location.pathname
        if (match) {
          setExpanded(prev => {
            const next = withoutSections(prev)
            next[sectionKey] = true
            if (isGroup(entry)) next[entry.label] = true
            return next
          })
        }
      }
    }
  }, [location.pathname])

  const toggle = (label: string) => setExpanded(prev => ({ ...prev, [label]: !prev[label] }))
  // Accordion toggle for top-level sections: only one open at a time. Clears every
  // other `section:*` key (nested group state is preserved).
  const toggleSection = (sectionKey: string) => setExpanded(prev => {
    const willOpen = !prev[sectionKey]
    const next = withoutSections(prev)
    if (willOpen) next[sectionKey] = true
    return next
  })
  const go = (path: string) => {
    onClose()
    navigate(path)
  }

  const renderLeaf = (item: NavItem, nested = false) => {
    const Icon = item.icon
    const active = location.pathname === item.path
    return (
      <button
        key={item.path}
        onClick={() => go(item.path)}
        className={`flex w-full items-center gap-3 py-2.5 text-left text-sm ${nested ? 'pl-11 pr-4' : 'px-4'} ${
          active ? 'bg-accent-soft font-semibold text-accent' : 'text-ink-soft hover:bg-surface-alt'
        }`}
      >
        <Icon className="h-5 w-5 shrink-0" />
        {item.label}
        {item.badgeKey && badge[item.badgeKey] > 0 && (
          <span className={`ml-auto text-[11px] font-bold text-white rounded-full min-w-[19px] h-[19px] px-1.5 grid place-items-center ${
            item.badgeKey === 'myUpkeep' ? 'bg-warn' : 'bg-accent'}`}>
            {badge[item.badgeKey]}
          </span>
        )}
      </button>
    )
  }

  const renderGroup = (group: NavGroup, kids: NavItem[]) => {
    const Icon = group.icon
    const isOpen = !!expanded[group.label]
    const hasActiveChild = kids.some(c => c.path === location.pathname)
    const Chevron = isOpen ? ChevronDown : ChevronRight
    return (
      <div key={group.label}>
        <button
          onClick={() => toggle(group.label)}
          aria-expanded={isOpen}
          className={`flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-surface-alt ${
            hasActiveChild && !isOpen ? 'font-semibold text-accent' : 'font-medium text-ink'
          }`}
        >
          <Icon className="h-5 w-5 shrink-0" />
          {group.label}
          <Chevron className="ml-auto h-4 w-4 shrink-0 text-ink-faint" />
        </button>
        {isOpen && (
          <div className="border-l border-line ml-[26px] bg-surface-alt/60">
            {kids.map(c => renderLeaf(c, true))}
          </div>
        )}
      </div>
    )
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
        className={`fixed inset-y-0 left-0 z-50 flex w-72 max-w-[80%] flex-col bg-surface-solid shadow-xl transition-transform duration-200 ${
          open ? 'translate-x-0' : '-translate-x-full'
        }`}
        role="navigation"
        aria-label="Main menu"
      >
        <div className="flex items-center justify-between border-b px-4 py-3">
          <Logo className="h-6 brightness-0" />
          <button onClick={onClose} aria-label="Close menu" className="rounded p-1 text-ink-soft hover:bg-surface-alt">
            <X className="h-5 w-5" />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto py-2">
          {NAV.map(({ section, entries }) => {
            const rendered = entries
              .map(entry => {
                if (isGroup(entry)) {
                  const kids = entry.children.filter(canSee)
                  return kids.length > 0 ? renderGroup(entry, kids) : null
                }
                return canSee(entry) ? renderLeaf(entry) : null
              })
              .filter(Boolean)
            if (rendered.length === 0) return null
            const sectionKey = `section:${section}`
            const isOpen = !!expanded[sectionKey]
            const Chevron = isOpen ? ChevronDown : ChevronRight
            return (
              <div key={section} className="mb-1">
                <button
                  onClick={() => toggleSection(sectionKey)}
                  aria-expanded={isOpen}
                  className="flex w-full items-center px-4 pb-1 pt-3 text-[11px] font-bold uppercase tracking-wide text-ink-faint hover:text-ink-soft"
                >
                  {section}
                  <Chevron className="ml-auto h-3.5 w-3.5 shrink-0" />
                </button>
                {isOpen && rendered}
              </div>
            )
          })}
        </nav>

        {/* Account actions. Lives here rather than in NAV because every entry in navItems.ts is
            role-gated by construction, and these two apply to everyone. */}
        <div className="border-t px-2 py-2">
          <button
            onClick={() => { onClose(); navigate('/change-password') }}
            className="flex w-full items-center gap-3 rounded px-2 py-2.5 text-left text-sm text-ink-soft hover:bg-surface-alt"
          >
            <KeyRound className="h-5 w-5 shrink-0" />
            Change password
          </button>
          <button
            onClick={() => { onClose(); logout() }}
            className="flex w-full items-center gap-3 rounded px-2 py-2.5 text-left text-sm text-ink-soft hover:bg-surface-alt"
          >
            <LogOut className="h-5 w-5 shrink-0" />
            Sign out
          </button>
        </div>
      </aside>
    </>
  )
}
