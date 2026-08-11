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
  // PIN is a separate, low-security convenience credential for the login-code path — changing it does
  // NOT revoke the session, so it stays inline (no sign-out) unlike a password change.
  const [pin, setPin] = useState('')
  const [pinConfirm, setPinConfirm] = useState('')
  const [pinBusy, setPinBusy] = useState(false)
  const [pinMsg, setPinMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const savePin = async (e: React.FormEvent) => {
    e.preventDefault()
    setPinMsg(null)
    if (!/^\d{4,8}$/.test(pin)) return setPinMsg({ ok: false, text: 'Your PIN must be 4 to 8 digits.' })
    if (pin !== pinConfirm) return setPinMsg({ ok: false, text: 'The two PINs do not match.' })
    setPinBusy(true)
    try {
      await apiPatch('/users/me/pin', { pin })
      setPinMsg({ ok: true, text: 'PIN saved. Use it with your login code to sign in.' })
      setPin(''); setPinConfirm('')
    } catch (err) {
      setPinMsg({ ok: false, text: apiErrorMessage(err) })
    } finally {
      setPinBusy(false)
    }
  }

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

      <div className="bg-white rounded-lg p-4 shadow-sm space-y-3">
        <p className="font-semibold text-sm text-gray-800">Login PIN</p>
        <p className="text-xs text-gray-500">
          For the quick sign-in with your 4-digit login code. 4 to 8 digits — pick something you'll
          remember. Setting it here replaces any existing PIN.
        </p>
        <form onSubmit={savePin} className="space-y-3">
          <div>
            <label className="text-sm font-medium text-gray-700">New PIN</label>
            <input type="password" inputMode="numeric" value={pin} autoComplete="off"
              onChange={e => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
              className="mt-1 w-full border rounded p-2 text-sm tracking-widest text-center" required />
          </div>
          <div>
            <label className="text-sm font-medium text-gray-700">Confirm PIN</label>
            <input type="password" inputMode="numeric" value={pinConfirm} autoComplete="off"
              onChange={e => setPinConfirm(e.target.value.replace(/\D/g, '').slice(0, 8))}
              className="mt-1 w-full border rounded p-2 text-sm tracking-widest text-center" required />
          </div>
          {pinMsg && (
            <p className={`rounded-lg border p-2 text-sm ${pinMsg.ok ? 'border-green-200 bg-green-50 text-green-700' : 'border-red-200 bg-red-50 text-red-700'}`}>{pinMsg.text}</p>
          )}
          <button type="submit" disabled={pinBusy}
            className="w-full bg-blue-600 text-white rounded-lg py-2 text-sm font-medium disabled:opacity-40">
            {pinBusy ? 'Saving…' : 'Save PIN'}
          </button>
        </form>
      </div>

      <p className="text-xs text-gray-500">
        Forgotten your password or PIN? Ask the plant manager to reset it for you.
      </p>
    </div>
  )
}
