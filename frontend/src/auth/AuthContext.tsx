import { createContext, useContext, useEffect, useState } from 'react'
import { onAuthStateChanged, signInWithEmailAndPassword, signOut } from 'firebase/auth'
import { auth } from '../firebase'
import { primaryRole } from './roles'

export type Role = 'plant_manager' | 'ops_manager' | 'accountant' | 'analyst' | 'quality_manager' | 'supervisor' |
            'inventory_manager' | 'miller' | 'siever' | 'packer' | 'housekeeping' | 'attendance_manager'

interface AuthUser {
  uid: string
  email: string | null
  roles: Role[]
  primaryRole: Role
  orgId: string
  displayName: string
}

interface AuthContextType {
  user: AuthUser | null
  loading: boolean
  login: (email: string, password: string) => Promise<void>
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
        setUser({
          uid: firebaseUser.uid,
          email: firebaseUser.email,
          roles: ((token.claims.roles as Role[] | undefined) ?? (token.claims.role ? [token.claims.role as Role] : [])),
          primaryRole: (primaryRole((token.claims.roles as string[] | undefined) ?? (token.claims.role ? [token.claims.role as string] : [])) as Role),
          orgId: token.claims.orgId as string,
          displayName: token.claims.displayName as string || firebaseUser.email || '',
        })
      } else {
        setUser(null)
      }
      setLoading(false)
    })
  }, [])

  const login = async (email: string, password: string) => {
    await signInWithEmailAndPassword(auth, email, password)
  }

  const logout = async () => {
    await signOut(auth)
  }

  return (
    <AuthContext.Provider value={{ user, loading, login, logout }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
