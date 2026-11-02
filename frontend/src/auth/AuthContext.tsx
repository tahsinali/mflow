import { createContext, useContext, useEffect, useState } from 'react'
import { onAuthStateChanged, signInWithEmailAndPassword, signInWithCustomToken, signOut } from 'firebase/auth'
import { auth } from '../firebase'
import { apiPostPublic, setReadOnlySession } from '../api/client'
import { primaryRole } from './roles'

export type Role = 'plant_manager' | 'ops_manager' | 'accountant' | 'analyst' | 'quality_manager' | 'supervisor' |
            'inventory_manager' | 'miller' | 'siever' | 'packer' | 'housekeeping' | 'hr' | 'npd_manager' | 'auditor'

interface AuthUser {
  uid: string
  email: string | null
  roles: Role[]
  primaryRole: Role
  orgId: string
  displayName: string
  // `auditor` — the external CA's view-only login. It reads as accountant (so every accountant screen
  // opens), the backend refuses its writes (middleware/auth.ts READ_ONLY_ROLE), and screens hide their
  // action buttons on this flag.
  readOnly: boolean
}

interface AuthContextType {
  user: AuthUser | null
  loading: boolean
  login: (email: string, password: string) => Promise<void>
  loginWithCode: (loginCode: string, pin: string) => Promise<void>
  logout: () => Promise<void>
}

const AuthContext = createContext<AuthContextType | null>(null)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    return onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        const token = await firebaseUser.getIdTokenResult()
        const granted = (token.claims.roles as Role[] | undefined) ?? (token.claims.role ? [token.claims.role as Role] : [])
        const readOnly = granted.includes('auditor')
        setReadOnlySession(readOnly)
        setUser({
          uid: firebaseUser.uid,
          email: firebaseUser.email,
          roles: readOnly && !granted.includes('accountant') ? [...granted, 'accountant'] : granted,
          primaryRole: primaryRole(granted) as Role,
          readOnly,
          orgId: token.claims.orgId as string,
          displayName: token.claims.displayName as string || firebaseUser.email || '',
        })
      } else {
        setReadOnlySession(false)
        setUser(null)
      }
      setLoading(false)
    })
  }, [])

  const login = async (email: string, password: string) => {
    await signInWithEmailAndPassword(auth, email, password)
  }

  // Floor "login code + PIN" path: the backend verifies the PIN and hands back a Firebase custom
  // token, which we redeem for a normal session. The resulting ID token carries the same custom
  // claims as an email login, so onAuthStateChanged above builds the AuthUser identically.
  const loginWithCode = async (loginCode: string, pin: string) => {
    const { token } = await apiPostPublic<{ token: string }>('/auth/code-login', { loginCode, pin })
    await signInWithCustomToken(auth, token)
  }

  const logout = async () => {
    await signOut(auth)
  }

  return (
    <AuthContext.Provider value={{ user, loading, login, loginWithCode, logout }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}

// True for the CA's view-only login (auditor): screens hide their action buttons on it.
export function useReadOnly(): boolean {
  return !!useContext(AuthContext)?.user?.readOnly
}
