import { useState } from 'react'
import { KeyRound } from 'lucide-react'
import { useAuth } from './AuthContext'
import { apiPatch, apiErrorMessage } from '../api/client'

// Self-service password change, open to every role (see the /users/me/password route). On success the
// backend revokes this account's refresh tokens, so the current session is on borrowed time — rather
// than let it expire mid-task somewhere confusing, we land on a done state whose only action is to
// sign back in with the new password. That also proves the new password works, immediately.
export default function ChangePasswordPage() {
  const { user, logout } = useAuth()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    if (next.length < 6) return setError('New password must be at least 6 characters.')
    if (next !== confirm) return setError('The two new passwords do not match.')
    if (next === current) return setError('Your new password must be different from your current one.')
    setBusy(true)
    try {
      await apiPatch('/users/me/password', { currentPassword: current, newPassword: next })
      setDone(true)
    } catch (err) {
      setError(apiErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  if (done) {
    return (
      <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
        <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
          <p className="font-semibold text-sm text-green-700">Password changed</p>
          <p className="text-sm text-gray-600">
            Sign in again with your new password. Anyone else signed in as you on another device will
            be signed out within the hour.
          </p>
          <button onClick={logout}
            className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-medium">Sign in again</button>
        </div>
      </div>
    )
  }

  const field = (label: string, value: string, set: (v: string) => void, autoComplete: string) => (
    <div>
      <label className="text-sm font-medium text-gray-700">{label}</label>
      <input type="password" value={value} onChange={e => set(e.target.value)} autoComplete={autoComplete}
        className="mt-1 w-full border rounded p-2 text-sm" required />
    </div>
  )

  return (
    <div className="min-h-screen bg-gray-50 p-4 space-y-4 max-w-md mx-auto">
      <h1 className="font-semibold text-gray-900 flex items-center gap-2">
        <KeyRound className="h-5 w-5 text-gray-500" /> Change password
      </h1>
      <p className="text-sm text-gray-500">
        Signed in as {user?.email}. Choose a password only you know — at least 6 characters.
      </p>

      <form onSubmit={submit} className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        {field('Current password', current, setCurrent, 'current-password')}
        {field('New password', next, setNext, 'new-password')}
        {field('Confirm new password', confirm, setConfirm, 'new-password')}
        {error && (
          <p className="rounded-lg border border-red-200 bg-red-50 p-2 text-sm text-red-700">{error}</p>
        )}
        <button type="submit" disabled={busy}
          className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-medium disabled:opacity-40">
          {busy ? 'Changing…' : 'Change password'}
        </button>
      </form>

      <p className="text-xs text-gray-500">
        Forgotten your password? Ask the plant manager to reset it for you.
      </p>
    </div>
  )
}
