import { useEffect, useState } from 'react'
import { apiGet, apiPost, apiPatch } from '../api/client'
import { useAuth } from '../auth/AuthContext'

const ROLES = ['plant_manager','ops_manager','quality_manager','supervisor',
  'inventory_manager','miller','siever','packer','dispatcher'] as const
type U = { id: string; email: string; displayName: string; roles: string[]; isActive: boolean }

export default function UsersAdminPage() {
  const { user } = useAuth()
  const [users, setUsers] = useState<U[]>([])
  const [err, setErr] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<string[]>([])
  const [form, setForm] = useState({ email: '', displayName: '', password: '', roles: [] as string[] })

  const load = async () => setUsers(await apiGet<U[]>('/users'))
  useEffect(() => { load() }, [])

  const toggle = (list: string[], r: string) => list.includes(r) ? list.filter(x => x !== r) : [...list, r]

  const create = async () => {
    setErr('')
    try {
      if (form.password.length < 6) return setErr('Password must be ≥6 characters')
      if (!form.roles.length) return setErr('Pick at least one role')
      await apiPost('/users', form)
      setForm({ email: '', displayName: '', password: '', roles: [] }); load()
    } catch { setErr('Create failed (email taken or invalid input)') }
  }

  const saveRoles = async (u: U) => {
    setErr('')
    try { await apiPatch(`/users/${u.id}/roles`, { roles: draft }); setEditing(null); load() }
    catch { setErr('Could not update roles (you can\'t remove your own Plant Manager role)') }
  }

  const toggleActive = async (u: U) => {
    setErr('')
    try { await apiPatch(`/users/${u.id}/active`, { isActive: !u.isActive }); load() }
    catch { setErr('Could not change status (you can\'t deactivate yourself)') }
  }

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-gray-900">Users &amp; Roles</h1>
      <a href="/admin" className="text-sm text-blue-600">← Admin</a>
      {err && <p className="text-sm text-red-600">{err}</p>}

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-2">
        <p className="font-semibold text-sm">Create account</p>
        <input className="w-full border rounded p-2 text-sm" placeholder="email"
          value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} />
        <input className="w-full border rounded p-2 text-sm" placeholder="name"
          value={form.displayName} onChange={e => setForm({ ...form, displayName: e.target.value })} />
        <input className="w-full border rounded p-2 text-sm" type="text" placeholder="initial password (≥6)"
          value={form.password} onChange={e => setForm({ ...form, password: e.target.value })} />
        <div className="flex flex-wrap gap-1">
          {ROLES.map(r => (
            <button key={r} type="button" onClick={() => setForm({ ...form, roles: toggle(form.roles, r) })}
              className={`text-xs rounded-full px-2 py-1 border ${form.roles.includes(r) ? 'bg-blue-600 text-white border-blue-600' : 'border-gray-300 text-gray-600'}`}>{r}</button>
          ))}
        </div>
        <button onClick={create} className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-medium">Create</button>
      </div>

      <div className="space-y-2">
        {users.map(u => {
          const isSelf = u.email === user?.email
          return (
            <div key={u.id} className={`bg-white rounded-lg p-3 shadow-sm ${u.isActive ? '' : 'opacity-50'}`}>
              <div className="flex justify-between items-start">
                <div><p className="font-medium text-sm">{u.displayName}</p><p className="text-xs text-gray-500">{u.email}</p></div>
                <button onClick={() => toggleActive(u)} disabled={isSelf}
                  className={`text-xs rounded px-2 py-1 border ${isSelf ? 'opacity-40' : ''}`}
                  title={isSelf ? 'You can\'t deactivate yourself' : ''}>{u.isActive ? 'Deactivate' : 'Activate'}</button>
              </div>
              {editing === u.id ? (
                <div className="mt-2 space-y-2">
                  <div className="flex flex-wrap gap-1">
                    {ROLES.map(r => (
                      <button key={r} type="button" onClick={() => setDraft(toggle(draft, r))}
                        className={`text-xs rounded-full px-2 py-1 border ${draft.includes(r) ? 'bg-blue-600 text-white border-blue-600' : 'border-gray-300 text-gray-600'}`}>{r}</button>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <button onClick={() => saveRoles(u)} className="text-xs bg-blue-600 text-white rounded px-3 py-1">Save</button>
                    <button onClick={() => setEditing(null)} className="text-xs border rounded px-3 py-1">Cancel</button>
                  </div>
                </div>
              ) : (
                <div className="mt-2 flex flex-wrap gap-1 items-center">
                  {u.roles.map(r => <span key={r} className="text-xs rounded-full px-2 py-0.5 bg-gray-100 text-gray-700">{r}</span>)}
                  <button onClick={() => { setEditing(u.id); setDraft(u.roles) }} className="text-xs text-blue-600 ml-1">edit</button>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
