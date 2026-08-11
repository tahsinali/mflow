import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from './AuthContext'
import { apiErrorMessage } from '../api/client'
import Logo from '../components/Logo'

type Mode = 'email' | 'code'
// Remember the last-used sign-in method per device, so a floor tablet reopens on Code and a
// manager's laptop reopens on Email — no toggling on every visit. It's only a UI default.
const MODE_KEY = 'mflow.loginMode'
const initialMode = (): Mode => (localStorage.getItem(MODE_KEY) === 'code' ? 'code' : 'email')

export default function LoginPage() {
  const { login, loginWithCode } = useAuth()
  const navigate = useNavigate()
  const [mode, setMode] = useState<Mode>(initialMode)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loginCode, setLoginCode] = useState('')
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const pickMode = (m: Mode) => { setMode(m); setError(''); localStorage.setItem(MODE_KEY, m) }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    setLoading(true)
    try {
      if (mode === 'code') await loginWithCode(loginCode, pin)
      else await login(email, password)
      navigate('/')
    } catch (err) {
      // Code path surfaces the specific backend reason (wrong PIN vs locked out); email stays generic
      // because Firebase throws client-side and we don't dissect its error codes.
      setError(mode === 'code' ? apiErrorMessage(err) : 'Invalid email or password')
    } finally {
      setLoading(false)
    }
  }

  const tabClass = (m: Mode) =>
    `flex-1 rounded-lg py-2 text-sm font-medium transition-colors ${
      mode === m ? 'bg-neutral-800 text-white' : 'text-gray-400 hover:text-gray-200'
    }`
  const inputClass =
    'mt-1 w-full bg-neutral-800 border border-neutral-700 text-white rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'

  return (
    <div className="min-h-screen bg-black flex items-center justify-center p-4">
      <div className="w-full max-w-sm bg-neutral-900 border border-neutral-800 rounded-2xl shadow-lg p-8">
        <Logo className="h-12 mb-3" />
        <p className="text-sm text-gray-400 mb-6">MillStory Operations</p>

        <div className="flex gap-1 bg-neutral-950 border border-neutral-800 rounded-xl p-1 mb-6">
          <button type="button" onClick={() => pickMode('code')} className={tabClass('code')}>Login code</button>
          <button type="button" onClick={() => pickMode('email')} className={tabClass('email')}>Email</button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'code' ? (
            <>
              <div>
                <label className="text-sm font-medium text-gray-300">Login code</label>
                <input
                  type="text" inputMode="numeric" autoComplete="off" maxLength={4}
                  value={loginCode}
                  onChange={e => setLoginCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  className={`${inputClass} tracking-[0.5em] text-center text-lg`}
                  placeholder="0000" autoFocus required
                />
              </div>
              <div>
                <label className="text-sm font-medium text-gray-300">PIN</label>
                <input
                  type="password" inputMode="numeric" autoComplete="off"
                  value={pin}
                  onChange={e => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
                  className={`${inputClass} tracking-[0.4em] text-center text-lg`}
                  placeholder="••••" required
                />
              </div>
            </>
          ) : (
            <>
              <div>
                <label className="text-sm font-medium text-gray-300">Email</label>
                <input type="email" value={email} onChange={e => setEmail(e.target.value)}
                  className={inputClass} autoFocus required />
              </div>
              <div>
                <label className="text-sm font-medium text-gray-300">Password</label>
                <input type="password" value={password} onChange={e => setPassword(e.target.value)}
                  className={inputClass} required />
              </div>
            </>
          )}

          {error && <p className="text-sm text-red-400">{error}</p>}
          <button type="submit" disabled={loading}
            className="w-full bg-blue-600 text-white rounded-lg py-2.5 text-sm font-medium disabled:opacity-50">
            {loading ? 'Signing in...' : 'Sign in'}
          </button>
        </form>
      </div>
    </div>
  )
}
