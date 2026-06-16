# MFlow Implementation Plan

> ⚠️ **STATUS (updated 2026-06-16): this is the original pre-project FORECAST / roadmap, not the live queue.**
> Reality has diverged from the week-by-week below (multi-mill, SKU→product rework, gamification, orchestration all emerged after this was written).
> - **Live source of truth for "what's next" → [`../BACKLOG.md`](../BACKLOG.md).** Groom that, not this.
> - **Actual progress:** Weeks 1–5 **done & merged** (scaffold/auth, data models + workflow engine, multi-mill milling, siever+QM, packing→dispatch + QC gates). Currently designing **Week 6 (Ops Manager: PO ingestion + job creation/consolidation + scheduling)**.
> - This doc is kept as a historical record of the early detailed steps + the coarse milestone view; it is **not** maintained at task granularity. Per-feature design lives in `../specs/`, per-feature build plans in this `plans/` folder.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a working V0 of MFlow — a role-based production operations app for MillStory — deployable to the floor in 8 weeks at 2 hours/day.

**Architecture:** React 19 + Vite frontend, Express on Firebase Functions backend, MongoDB Atlas database, Firebase Auth + RTDB + Storage + Hosting. Each task fits in one 2-hour session.

**Tech Stack:** React 19, Vite, Tailwind CSS, shadcn/ui, Firebase (Auth, Functions, RTDB, Storage, Hosting), MongoDB Atlas, Mongoose, Express, Anthropic SDK (PDF parsing later)

**Project root:** `~/code/mflow/`

---

## Week 1, Session 1: Project Scaffold

**Files:**
- Create: `mflow/frontend/` (Vite React app)
- Create: `mflow/backend/` (Firebase Functions + Express)
- Create: `mflow/firebase.json`
- Create: `mflow/.firebaserc`

- [ ] **Step 1: Create project structure**

```bash
mkdir -p ~/code/mflow
cd ~/code/mflow
mkdir frontend backend
```

- [ ] **Step 2: Scaffold frontend**

```bash
cd ~/code/mflow/frontend
npm create vite@latest . -- --template react-ts
npm install
npm install -D tailwindcss postcss autoprefixer
npx tailwindcss init -p
npm install @radix-ui/react-slot class-variance-authority clsx tailwind-merge lucide-react
npm install firebase
npm install react-router-dom
```

- [ ] **Step 3: Configure Tailwind**

Replace `frontend/tailwind.config.js`:
```js
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: { extend: {} },
  plugins: [],
}
```

Replace `frontend/src/index.css`:
```css
@tailwind base;
@tailwind components;
@tailwind utilities;
```

- [ ] **Step 4: Scaffold backend**

```bash
cd ~/code/mflow/backend
npm init -y
npm install express mongoose cors dotenv firebase-admin
npm install -D typescript @types/express @types/node ts-node
```

- [ ] **Step 5: Install Firebase CLI and initialize**

```bash
cd ~/code/mflow
npm install -g firebase-tools
firebase login
firebase init
```

When prompted:
- Select: **Functions** and **Hosting**
- Functions language: **JavaScript**
- Hosting public dir: **frontend/dist**
- Single-page app: **Yes**

- [ ] **Step 6: Verify frontend runs**

```bash
cd ~/code/mflow/frontend
npm run dev
```

Expected: Vite dev server at `http://localhost:5173` showing default React page.

- [ ] **Step 7: Commit**

```bash
cd ~/code/mflow
git init
echo "node_modules\n.env\ndist\n.firebase" > .gitignore
git add .
git commit -m "feat: scaffold frontend and backend"
```

---

## Week 1, Session 2: Firebase + MongoDB Setup

**Files:**
- Create: `frontend/src/firebase.ts`
- Create: `backend/src/db.ts`
- Create: `backend/.env`

- [ ] **Step 1: Create Firebase project**

Go to https://console.firebase.google.com → New project → name it `mflow-millstory` → disable Google Analytics → Create.

Then: Project Settings → Add app → Web app → name `mflow-web` → Register. Copy the config object.

- [ ] **Step 2: Enable Firebase Auth**

Firebase console → Authentication → Get started → Email/Password → Enable → Save.

- [ ] **Step 3: Enable Firebase RTDB**

Firebase console → Realtime Database → Create database → Start in **test mode** → Pick nearest region.

- [ ] **Step 4: Create `frontend/src/firebase.ts`**

```typescript
import { initializeApp } from 'firebase/app'
import { getAuth } from 'firebase/auth'
import { getDatabase } from 'firebase/database'
import { getStorage } from 'firebase/storage'

const firebaseConfig = {
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_AUTH_DOMAIN",
  databaseURL: "YOUR_DATABASE_URL",
  projectId: "YOUR_PROJECT_ID",
  storageBucket: "YOUR_STORAGE_BUCKET",
  messagingSenderId: "YOUR_MESSAGING_SENDER_ID",
  appId: "YOUR_APP_ID"
}

const app = initializeApp(firebaseConfig)
export const auth = getAuth(app)
export const db = getDatabase(app)
export const storage = getStorage(app)
```

Replace values from Firebase console.

- [ ] **Step 5: Create MongoDB Atlas cluster**

Go to https://cloud.mongodb.com → Create account → New Project → `mflow` → Create free M0 cluster → Region: Mumbai → Create.

Security → Database Access → Add user → username `mflow-admin`, auto-generate password, save password somewhere safe → Built-in role: Atlas Admin.

Security → Network Access → Add IP Address → Allow access from anywhere (0.0.0.0/0) for now.

Connect → Drivers → Node.js → Copy connection string.

- [ ] **Step 6: Create `backend/.env`**

```
MONGODB_URI=mongodb+srv://mflow-admin:YOUR_PASSWORD@cluster0.xxxxx.mongodb.net/mflow?retryWrites=true&w=majority
FIREBASE_PROJECT_ID=mflow-millstory
```

- [ ] **Step 7: Create `backend/src/db.ts`**

```typescript
import mongoose from 'mongoose'

let connected = false

export async function connectDB() {
  if (connected) return
  await mongoose.connect(process.env.MONGODB_URI!)
  connected = true
  console.log('MongoDB connected')
}
```

- [ ] **Step 8: Test MongoDB connection**

Create `backend/src/test-db.ts`:
```typescript
import 'dotenv/config'
import { connectDB } from './db'

connectDB().then(() => {
  console.log('Connection successful')
  process.exit(0)
}).catch(err => {
  console.error(err)
  process.exit(1)
})
```

Run: `cd backend && npx ts-node src/test-db.ts`
Expected: `MongoDB connected` then `Connection successful`

- [ ] **Step 9: Commit**

```bash
git add .
git commit -m "feat: firebase and mongodb connected"
```

---

## Week 1, Session 3: Auth + Role Routing

**Files:**
- Create: `frontend/src/auth/AuthContext.tsx`
- Create: `frontend/src/auth/LoginPage.tsx`
- Create: `frontend/src/auth/ProtectedRoute.tsx`
- Modify: `frontend/src/main.tsx`
- Modify: `frontend/src/App.tsx`

- [ ] **Step 1: Create `frontend/src/auth/AuthContext.tsx`**

```typescript
import { createContext, useContext, useEffect, useState } from 'react'
import { User, onAuthStateChanged, signInWithEmailAndPassword, signOut } from 'firebase/auth'
import { auth } from '../firebase'

type Role = 'plant_manager' | 'ops_manager' | 'quality_manager' | 'supervisor' |
            'inventory_manager' | 'miller' | 'siever' | 'packer' | 'dispatcher'

interface AuthUser {
  uid: string
  email: string | null
  role: Role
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
          role: token.claims.role as Role,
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
```

- [ ] **Step 2: Create `frontend/src/auth/LoginPage.tsx`**

```typescript
import { useState } from 'react'
import { useAuth } from './AuthContext'

export default function LoginPage() {
  const { login } = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    setLoading(true)
    try {
      await login(email, password)
    } catch {
      setError('Invalid email or password')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
      <div className="w-full max-w-sm bg-white rounded-2xl shadow-sm p-8">
        <h1 className="text-2xl font-bold text-gray-900 mb-1">MFlow</h1>
        <p className="text-sm text-gray-500 mb-8">MillStory Operations</p>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="text-sm font-medium text-gray-700">Email</label>
            <input
              type="email"
              value={email}
              onChange={e => setEmail(e.target.value)}
              className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            />
          </div>
          <div>
            <label className="text-sm font-medium text-gray-700">Password</label>
            <input
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              className="mt-1 w-full border border-gray-200 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            />
          </div>
          {error && <p className="text-sm text-red-600">{error}</p>}
          <button
            type="submit"
            disabled={loading}
            className="w-full bg-blue-600 text-white rounded-lg py-2.5 text-sm font-medium disabled:opacity-50"
          >
            {loading ? 'Signing in...' : 'Sign in'}
          </button>
        </form>
      </div>
    </div>
  )
}
```

- [ ] **Step 3: Create `frontend/src/auth/ProtectedRoute.tsx`**

```typescript
import { Navigate } from 'react-router-dom'
import { useAuth } from './AuthContext'

export default function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth()
  if (loading) return <div className="min-h-screen flex items-center justify-center text-gray-400">Loading...</div>
  if (!user) return <Navigate to="/login" replace />
  return <>{children}</>
}
```

- [ ] **Step 4: Replace `frontend/src/App.tsx`**

```typescript
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { AuthProvider, useAuth } from './auth/AuthContext'
import LoginPage from './auth/LoginPage'
import ProtectedRoute from './auth/ProtectedRoute'

function RoleRouter() {
  const { user } = useAuth()
  if (!user) return null
  const roleRoutes: Record<string, string> = {
    plant_manager: '/dashboard',
    ops_manager: '/ops',
    quality_manager: '/quality',
    supervisor: '/supervisor',
    inventory_manager: '/inventory',
    miller: '/tasks',
    siever: '/tasks',
    packer: '/tasks',
    dispatcher: '/tasks',
  }
  return <Navigate to={roleRoutes[user.role] || '/tasks'} replace />
}

function PlaceholderPage({ title }: { title: string }) {
  const { user, logout } = useAuth()
  return (
    <div className="min-h-screen bg-gray-50 p-6">
      <div className="flex justify-between items-center mb-6">
        <h1 className="text-xl font-bold">{title}</h1>
        <button onClick={logout} className="text-sm text-gray-500">Sign out</button>
      </div>
      <p className="text-gray-400">Logged in as {user?.email} ({user?.role})</p>
    </div>
  )
}

export default function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/" element={<ProtectedRoute><RoleRouter /></ProtectedRoute>} />
          <Route path="/tasks" element={<ProtectedRoute><PlaceholderPage title="Task Queue" /></ProtectedRoute>} />
          <Route path="/ops" element={<ProtectedRoute><PlaceholderPage title="Ops Manager" /></ProtectedRoute>} />
          <Route path="/quality" element={<ProtectedRoute><PlaceholderPage title="Quality Manager" /></ProtectedRoute>} />
          <Route path="/supervisor" element={<ProtectedRoute><PlaceholderPage title="Supervisor" /></ProtectedRoute>} />
          <Route path="/inventory" element={<ProtectedRoute><PlaceholderPage title="Inventory Manager" /></ProtectedRoute>} />
          <Route path="/dashboard" element={<ProtectedRoute><PlaceholderPage title="Plant Manager Dashboard" /></ProtectedRoute>} />
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  )
}
```

- [ ] **Step 5: Replace `frontend/src/main.tsx`**

```typescript
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import './index.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
```

- [ ] **Step 6: Run and verify routing works**

```bash
cd frontend && npm run dev
```

Navigate to `http://localhost:5173` — should redirect to `/login`. Login page should render. (Login won't work yet — no users created.)

- [ ] **Step 7: Commit**

```bash
git add . && git commit -m "feat: auth context and role-based routing"
```

---

## Week 1, Session 4: Backend Express + First User

**Files:**
- Create: `backend/src/index.ts`
- Create: `backend/src/middleware/auth.ts`
- Create: `backend/src/routes/users.ts`

- [ ] **Step 1: Create `backend/src/index.ts`**

```typescript
import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import { connectDB } from './db'
import usersRouter from './routes/users'

const app = express()
app.use(cors())
app.use(express.json())

app.get('/health', (_, res) => res.json({ ok: true }))
app.use('/api/users', usersRouter)

const PORT = process.env.PORT || 4000
connectDB().then(() => {
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`))
})

export default app
```

- [ ] **Step 2: Create `backend/src/middleware/auth.ts`**

```typescript
import { Request, Response, NextFunction } from 'express'
import admin from 'firebase-admin'

if (!admin.apps.length) {
  admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.split('Bearer ')[1]
  if (!token) return res.status(401).json({ error: 'No token' })
  try {
    const decoded = await admin.auth().verifyIdToken(token)
    res.locals.uid = decoded.uid
    res.locals.role = decoded.role
    res.locals.orgId = decoded.orgId
    next()
  } catch {
    res.status(401).json({ error: 'Invalid token' })
  }
}
```

- [ ] **Step 3: Create `backend/src/models/User.ts`**

```typescript
import mongoose from 'mongoose'

const UserSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  firebaseUid: { type: String, required: true, unique: true },
  email: { type: String, required: true },
  displayName: { type: String, required: true },
  role: {
    type: String,
    enum: ['plant_manager','ops_manager','quality_manager','supervisor',
           'inventory_manager','miller','siever','packer','dispatcher'],
    required: true
  },
  secondaryRoles: [String],
  wageType: { type: String, enum: ['daily','hourly','monthly'] },
  wageRate: Number,
  isActive: { type: Boolean, default: true },
}, { timestamps: true })

export default mongoose.model('User', UserSchema)
```

- [ ] **Step 4: Create `backend/src/routes/users.ts`**

```typescript
import { Router } from 'express'
import admin from 'firebase-admin'
import User from '../models/User'
import { requireAuth } from '../middleware/auth'

const router = Router()

// Create user — Plant Manager only
router.post('/', requireAuth, async (req, res) => {
  if (res.locals.role !== 'plant_manager') return res.status(403).json({ error: 'Forbidden' })
  const { email, password, displayName, role, orgId } = req.body
  try {
    const firebaseUser = await admin.auth().createUser({ email, password, displayName })
    await admin.auth().setCustomUserClaims(firebaseUser.uid, { role, orgId, displayName })
    const user = await User.create({
      orgId, firebaseUid: firebaseUser.uid, email, displayName, role
    })
    res.json(user)
  } catch (err: any) {
    res.status(400).json({ error: err.message })
  }
})

router.get('/me', requireAuth, async (req, res) => {
  const user = await User.findOne({ firebaseUid: res.locals.uid })
  res.json(user)
})

export default router
```

- [ ] **Step 5: Add start script to `backend/package.json`**

```json
{
  "scripts": {
    "dev": "ts-node src/index.ts",
    "start": "node dist/index.js"
  }
}
```

- [ ] **Step 6: Run backend**

```bash
cd backend && npm run dev
```

Expected: `MongoDB connected` and `Server running on port 4000`

Test: `curl http://localhost:4000/health` → `{"ok":true}`

- [ ] **Step 7: Create first user via script**

Create `backend/src/seed-users.ts`:
```typescript
import 'dotenv/config'
import { connectDB } from './db'
import admin from 'firebase-admin'
import User from './models/User'

if (!admin.apps.length) admin.initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID })

async function seed() {
  await connectDB()
  const ORG_ID = 'millstory-noida'

  const users = [
    { email: 'tahsin@millstory.in', password: 'change-me-1', displayName: 'Tahsin', role: 'plant_manager' },
    { email: 'shobhit@millstory.in', password: 'change-me-2', displayName: 'Shobhit', role: 'ops_manager' },
    { email: 'vedika@millstory.in', password: 'change-me-3', displayName: 'Vedika', role: 'quality_manager' },
    { email: 'sonu@millstory.in', password: 'change-me-4', displayName: 'Sonu', role: 'supervisor' },
    { email: 'raja@millstory.in', password: 'change-me-5', displayName: 'Raja', role: 'miller' },
  ]

  for (const u of users) {
    try {
      const fb = await admin.auth().createUser({ email: u.email, password: u.password, displayName: u.displayName })
      await admin.auth().setCustomUserClaims(fb.uid, { role: u.role, orgId: ORG_ID, displayName: u.displayName })
      await User.create({ orgId: ORG_ID, firebaseUid: fb.uid, email: u.email, displayName: u.displayName, role: u.role })
      console.log(`Created: ${u.email}`)
    } catch (e: any) {
      console.log(`Skip ${u.email}: ${e.message}`)
    }
  }
  process.exit(0)
}

seed()
```

Run: `npx ts-node src/seed-users.ts`

Expected: 5 lines of `Created: ...`

- [ ] **Step 8: Test login in browser**

Open `http://localhost:5173/login` → login with `tahsin@millstory.in` / `change-me-1` → should redirect to `/dashboard`.

- [ ] **Step 9: Commit**

```bash
git add . && git commit -m "feat: backend api, user model, seed users"
```

---

## Week 2, Session 1: Core Data Models

**Files:**
- Create: `backend/src/models/Organization.ts`
- Create: `backend/src/models/ProductionJob.ts`
- Create: `backend/src/models/Task.ts`
- Create: `backend/src/models/Equipment.ts`

- [ ] **Step 1: Create `backend/src/models/Organization.ts`**

```typescript
import mongoose from 'mongoose'

const OrgSchema = new mongoose.Schema({
  name: { type: String, required: true },
  slug: { type: String, required: true, unique: true },
  type: { type: String, enum: ['platform_admin', 'standard'], default: 'standard' },
  branding: {
    appName: { type: String, default: 'MFlow' },
    logoUrl: String,
    primaryColor: { type: String, default: '#2563eb' },
  },
  productCategories: [{ type: String, enum: ['flour', 'spice', 'mix'] }],
  subscriptionTier: { type: String, enum: ['starter', 'growth', 'enterprise'], default: 'starter' },
  settings: {
    timezone: { type: String, default: 'Asia/Kolkata' },
    currency: { type: String, default: 'INR' },
    drumVolumeLitres: Number,
    weeklyMaintenanceDay: String,
    millCheckIntervalMinutes: { type: Number, default: 45 },
    psdCheckIntervalHours: { type: Number, default: 2 },
    hygieneCheckIntervalMinutes: { type: Number, default: 90 },
    hygieneEscalationMinutes: { type: Number, default: 30 },
    absenteeismGracePeriodMinutes: { type: Number, default: 30 },
    jobAtRiskHoursBeforeDeadline: { type: Number, default: 4 },
    poEmailAddress: String,
  },
  isActive: { type: Boolean, default: true },
}, { timestamps: true })

export default mongoose.model('Organization', OrgSchema)
```

- [ ] **Step 2: Create `backend/src/models/ProductionJob.ts`**

```typescript
import mongoose from 'mongoose'

const ProductionJobSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  product: { type: String, required: true },
  productCategory: { type: String, enum: ['flour', 'spice', 'mix'], required: true },
  qty: { type: Number, required: true },
  unit: { type: String, default: 'kg' },
  status: {
    type: String,
    enum: ['pending', 'in_progress', 'qc_hold', 'completed', 'cancelled'],
    default: 'pending'
  },
  priority: { type: String, enum: ['urgent', 'normal', 'low'], default: 'normal' },
  deliveryDeadline: { type: Date, required: true },
  plannedDate: Date,
  plannedEquipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment' },
  batchCode: String,
  mfgDate: Date,
  expiryDate: Date,
  batchCodeReleasedBy: String,
  batchCodeReleasedAt: Date,
  batchCodeApproved: { type: Boolean, default: false },
  batchCodePhotoUrl: String,
  clientName: String,
  poNumber: String,
  grainVariety: String,
  materialLots: [{
    materialLotId: { type: mongoose.Schema.Types.ObjectId, ref: 'MaterialLot' },
    qtyUsedKg: Number,
  }],
  createdBy: { type: String, required: true },
}, { timestamps: true })

export default mongoose.model('ProductionJob', ProductionJobSchema)
```

- [ ] **Step 3: Create `backend/src/models/Task.ts`**

```typescript
import mongoose from 'mongoose'

const TaskSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionJob', required: true, index: true },
  taskType: { type: String, required: true },
  roleRequired: {
    type: String,
    enum: ['plant_manager','ops_manager','quality_manager','supervisor',
           'inventory_manager','miller','siever','packer','dispatcher'],
    required: true
  },
  assignedTo: { type: String },           // firebase uid
  assignedToName: { type: String },
  dependsOn: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Task' }],
  status: {
    type: String,
    enum: ['locked', 'ready', 'in_progress', 'done', 'blocked'],
    default: 'locked'
  },
  readyAt: Date,
  startedAt: Date,
  completedAt: Date,
  durationMinutes: Number,
  completionData: { type: mongoose.Schema.Types.Mixed, default: {} },
  notes: String,
  photoUrls: [String],
  equipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment' },
  sequence: { type: Number, required: true },
}, { timestamps: true })

TaskSchema.index({ orgId: 1, status: 1, roleRequired: 1 })
TaskSchema.index({ orgId: 1, assignedTo: 1, status: 1 })

export default mongoose.model('Task', TaskSchema)
```

- [ ] **Step 4: Create `backend/src/models/Equipment.ts`**

```typescript
import mongoose from 'mongoose'

const EquipmentSchema = new mongoose.Schema({
  orgId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  machineNumber: Number,
  type: {
    type: String,
    enum: ['stone_mill', 'sieve', 'heat_sealer', 'filler', 'metal_detector'],
    required: true
  },
  stoneType: { type: String, enum: ['natural_granite', 'emery', null] },
  manufacturer: String,
  isActive: { type: Boolean, default: true },
}, { timestamps: true })

export default mongoose.model('Equipment', EquipmentSchema)
```

- [ ] **Step 5: Seed organization and equipment**

Create `backend/src/seed-org.ts`:
```typescript
import 'dotenv/config'
import { connectDB } from './db'
import Organization from './models/Organization'
import Equipment from './models/Equipment'

async function seed() {
  await connectDB()
  const ORG_ID = 'millstory-noida'

  await Organization.findOneAndUpdate(
    { slug: ORG_ID },
    {
      name: 'MillStory Noida',
      slug: ORG_ID,
      type: 'platform_admin',
      productCategories: ['flour', 'spice', 'mix'],
      settings: {
        drumVolumeLitres: 50,
        weeklyMaintenanceDay: 'sunday',
        poEmailAddress: 'ops-po@millstory.in',
      }
    },
    { upsert: true, new: true }
  )
  console.log('Org created')

  const mills = Array.from({ length: 5 }, (_, i) => ({
    orgId: ORG_ID,
    name: `Mill ${i + 1}`,
    machineNumber: i + 1,
    type: 'stone_mill',
    stoneType: 'natural_granite',
    manufacturer: 'Millstory Custom',
  }))

  for (const m of mills) {
    await Equipment.findOneAndUpdate(
      { orgId: m.orgId, machineNumber: m.machineNumber },
      m,
      { upsert: true }
    )
  }
  console.log('Equipment seeded')
  process.exit(0)
}

seed()
```

Run: `npx ts-node src/seed-org.ts`

- [ ] **Step 6: Commit**

```bash
git add . && git commit -m "feat: core data models and seed data"
```

---

## Week 2, Session 2: Workflow Template Engine

**Files:**
- Create: `backend/src/workflows/flour.ts`
- Create: `backend/src/services/taskEngine.ts`

- [ ] **Step 1: Create `backend/src/workflows/flour.ts`**

This defines the full flour task graph. Each task has a type, role, sequence number, and which task types it depends on.

```typescript
export interface TaskTemplate {
  taskType: string
  roleRequired: string
  sequence: number
  dependsOn: string[]   // task types this depends on
  displayName: string
}

export const flourWorkflow: TaskTemplate[] = [
  // Grain receipt
  { taskType: 'inv_receive_grain', roleRequired: 'inventory_manager', sequence: 1, dependsOn: [], displayName: 'Receive Grain Delivery' },
  // Grain inspection
  { taskType: 'qm_grain_inspection', roleRequired: 'quality_manager', sequence: 2, dependsOn: ['inv_receive_grain'], displayName: 'Grain Inspection' },
  // Milling
  { taskType: 'miller_mill_setup', roleRequired: 'miller', sequence: 3, dependsOn: ['qm_grain_inspection'], displayName: 'Mill Setup' },
  { taskType: 'miller_clean_mill_pre_run', roleRequired: 'miller', sequence: 4, dependsOn: ['miller_mill_setup'], displayName: 'Pre-Run Mill Clean' },
  { taskType: 'miller_trial_run', roleRequired: 'miller', sequence: 5, dependsOn: ['miller_clean_mill_pre_run'], displayName: 'Trial Run (2kg)' },
  { taskType: 'qm_trial_psd_check', roleRequired: 'quality_manager', sequence: 6, dependsOn: ['miller_trial_run'], displayName: 'Trial PSD Check' },
  { taskType: 'miller_log_hopper_input', roleRequired: 'miller', sequence: 7, dependsOn: ['qm_trial_psd_check'], displayName: 'Log Hopper Input' },
  { taskType: 'miller_full_milling_run', roleRequired: 'miller', sequence: 8, dependsOn: ['miller_log_hopper_input'], displayName: 'Full Milling Run' },
  { taskType: 'miller_clean_mill_post_run', roleRequired: 'miller', sequence: 9, dependsOn: ['miller_full_milling_run'], displayName: 'Post-Run Mill Clean' },
  // Sieving
  { taskType: 'siever_sieve_setup', roleRequired: 'siever', sequence: 10, dependsOn: ['miller_clean_mill_post_run'], displayName: 'Sieve Setup' },
  { taskType: 'siever_confirm_mesh_fitted', roleRequired: 'siever', sequence: 11, dependsOn: ['siever_sieve_setup'], displayName: 'Confirm Mesh Fitted' },
  { taskType: 'siever_clean_sieve_pre_run', roleRequired: 'siever', sequence: 12, dependsOn: ['siever_confirm_mesh_fitted'], displayName: 'Pre-Run Sieve Clean' },
  { taskType: 'siever_sieve_run', roleRequired: 'siever', sequence: 13, dependsOn: ['siever_clean_sieve_pre_run'], displayName: 'Sieve Run' },
  { taskType: 'siever_label_flour_drums', roleRequired: 'siever', sequence: 14, dependsOn: ['siever_sieve_run'], displayName: 'Label Flour Drums' },
  { taskType: 'siever_log_choker', roleRequired: 'siever', sequence: 15, dependsOn: ['siever_label_flour_drums'], displayName: 'Log Choker Output' },
  { taskType: 'qm_flour_moisture_test', roleRequired: 'quality_manager', sequence: 16, dependsOn: ['siever_log_choker'], displayName: 'Flour Moisture Test' },
  { taskType: 'siever_clean_sieve_post_run', roleRequired: 'siever', sequence: 17, dependsOn: ['qm_flour_moisture_test'], displayName: 'Post-Run Sieve Clean' },
  // QC Gate 1
  { taskType: 'qm_qc_gate_1', roleRequired: 'quality_manager', sequence: 18, dependsOn: ['siever_clean_sieve_post_run'], displayName: 'QC Gate 1' },
  // Batch coding track (parallel — starts at sequence 3 alongside milling)
  { taskType: 'packer_print_sample_pouches', roleRequired: 'packer', sequence: 19, dependsOn: ['qm_qc_gate_1'], displayName: 'Print Sample Pouches' },
  { taskType: 'packer_upload_sample_photo', roleRequired: 'packer', sequence: 20, dependsOn: ['packer_print_sample_pouches'], displayName: 'Upload Pouch Photo' },
  { taskType: 'qm_review_batch_code_photo', roleRequired: 'quality_manager', sequence: 21, dependsOn: ['packer_upload_sample_photo'], displayName: 'Review Batch Code Photo' },
  { taskType: 'packer_code_all_pouches', roleRequired: 'packer', sequence: 22, dependsOn: ['qm_review_batch_code_photo'], displayName: 'Code All Pouches' },
  // Packing
  { taskType: 'packer_fill_pouches', roleRequired: 'packer', sequence: 23, dependsOn: ['packer_code_all_pouches'], displayName: 'Fill Pouches' },
  { taskType: 'packer_seal_pouches', roleRequired: 'packer', sequence: 24, dependsOn: ['packer_fill_pouches'], displayName: 'Seal Pouches' },
  { taskType: 'qm_metal_detection', roleRequired: 'quality_manager', sequence: 25, dependsOn: ['packer_seal_pouches'], displayName: 'Metal Detection' },
  { taskType: 'qm_qc_gate_2', roleRequired: 'quality_manager', sequence: 26, dependsOn: ['qm_metal_detection'], displayName: 'QC Gate 2' },
  { taskType: 'packer_box_and_carton', roleRequired: 'packer', sequence: 27, dependsOn: ['qm_qc_gate_2'], displayName: 'Box & Carton' },
  // Dispatch
  { taskType: 'dispatcher_dispatch', roleRequired: 'dispatcher', sequence: 28, dependsOn: ['packer_box_and_carton'], displayName: 'Dispatch' },
]
```

- [ ] **Step 2: Create `backend/src/services/taskEngine.ts`**

```typescript
import Task from '../models/Task'
import { flourWorkflow, TaskTemplate } from '../workflows/flour'

const workflowMap: Record<string, TaskTemplate[]> = {
  flour: flourWorkflow,
  // spice and mix added later
}

export async function createTasksForJob(jobId: string, orgId: string, productCategory: string) {
  const template = workflowMap[productCategory]
  if (!template) throw new Error(`No workflow for category: ${productCategory}`)

  // Create all tasks as locked
  const createdTasks = await Task.insertMany(
    template.map(t => ({
      orgId,
      jobId,
      taskType: t.taskType,
      roleRequired: t.roleRequired,
      sequence: t.sequence,
      status: 'locked',
      dependsOn: [],  // we'll wire dependencies after insert
      completionData: {},
    }))
  )

  // Build taskType → _id map
  const typeToId = new Map(createdTasks.map(t => [t.taskType, t._id]))

  // Wire dependencies
  for (let i = 0; i < template.length; i++) {
    const depIds = template[i].dependsOn
      .map(depType => typeToId.get(depType))
      .filter(Boolean)

    await Task.findByIdAndUpdate(createdTasks[i]._id, { dependsOn: depIds })
  }

  // Unlock tasks with no dependencies
  const rootTasks = createdTasks.filter((_, i) => template[i].dependsOn.length === 0)
  for (const task of rootTasks) {
    await Task.findByIdAndUpdate(task._id, { status: 'ready', readyAt: new Date() })
  }

  return createdTasks
}

export async function completeTask(taskId: string, completionData: Record<string, any>, userId: string, userName: string) {
  const task = await Task.findById(taskId)
  if (!task) throw new Error('Task not found')
  if (task.assignedTo !== userId) throw new Error('Not assigned to you')

  const now = new Date()
  const durationMinutes = task.startedAt
    ? Math.round((now.getTime() - task.startedAt.getTime()) / 60000)
    : 0

  await Task.findByIdAndUpdate(taskId, {
    status: 'done',
    completedAt: now,
    durationMinutes,
    completionData,
  })

  // Unlock tasks whose all dependencies are now done
  const allJobTasks = await Task.find({ jobId: task.jobId })
  const doneTasks = new Set(allJobTasks.filter(t => t.status === 'done').map(t => t._id.toString()))
  doneTasks.add(taskId)  // include current

  for (const jobTask of allJobTasks) {
    if (jobTask.status !== 'locked') continue
    const allDepsDone = jobTask.dependsOn.every(depId => doneTasks.has(depId.toString()))
    if (allDepsDone) {
      await Task.findByIdAndUpdate(jobTask._id, { status: 'ready', readyAt: new Date() })
    }
  }
}

export async function startTask(taskId: string, userId: string, userName: string) {
  await Task.findByIdAndUpdate(taskId, {
    status: 'in_progress',
    assignedTo: userId,
    assignedToName: userName,
    startedAt: new Date(),
  })
}
```

- [ ] **Step 3: Test task engine with a script**

Create `backend/src/test-task-engine.ts`:
```typescript
import 'dotenv/config'
import { connectDB } from './db'
import { createTasksForJob } from './services/taskEngine'
import Task from './models/Task'

async function test() {
  await connectDB()
  const fakeJobId = '000000000000000000000001' as any
  const tasks = await createTasksForJob(fakeJobId, 'millstory-noida', 'flour')
  console.log(`Created ${tasks.length} tasks`)
  const ready = await Task.find({ jobId: fakeJobId, status: 'ready' })
  console.log(`Ready tasks: ${ready.map(t => t.taskType).join(', ')}`)
  await Task.deleteMany({ jobId: fakeJobId })
  process.exit(0)
}

test()
```

Run: `npx ts-node src/test-task-engine.ts`
Expected: `Created 28 tasks` and `Ready tasks: inv_receive_grain`

- [ ] **Step 4: Commit**

```bash
git add . && git commit -m "feat: workflow template engine and task graph generation"
```

---

## Week 2, Session 3: Job Creation API + Routes

**Files:**
- Create: `backend/src/routes/jobs.ts`
- Create: `backend/src/routes/tasks.ts`
- Modify: `backend/src/index.ts`

- [ ] **Step 1: Create `backend/src/routes/jobs.ts`**

```typescript
import { Router } from 'express'
import ProductionJob from '../models/ProductionJob'
import { createTasksForJob } from '../services/taskEngine'
import { requireAuth } from '../middleware/auth'

const router = Router()

router.post('/', requireAuth, async (req, res) => {
  if (!['plant_manager', 'ops_manager'].includes(res.locals.role)) {
    return res.status(403).json({ error: 'Forbidden' })
  }
  try {
    const job = await ProductionJob.create({
      ...req.body,
      orgId: res.locals.orgId,
      createdBy: res.locals.uid,
    })
    await createTasksForJob(job._id.toString(), res.locals.orgId, job.productCategory)
    res.json(job)
  } catch (err: any) {
    res.status(400).json({ error: err.message })
  }
})

router.get('/', requireAuth, async (req, res) => {
  const jobs = await ProductionJob.find({ orgId: res.locals.orgId })
    .sort({ priority: 1, deliveryDeadline: 1 })
    .limit(50)
  res.json(jobs)
})

router.get('/:id', requireAuth, async (req, res) => {
  const job = await ProductionJob.findOne({ _id: req.params.id, orgId: res.locals.orgId })
  if (!job) return res.status(404).json({ error: 'Not found' })
  res.json(job)
})

export default router
```

- [ ] **Step 2: Create `backend/src/routes/tasks.ts`**

```typescript
import { Router } from 'express'
import Task from '../models/Task'
import { startTask, completeTask } from '../services/taskEngine'
import { requireAuth } from '../middleware/auth'

const router = Router()

// My tasks — ready tasks for my role
router.get('/my', requireAuth, async (req, res) => {
  const tasks = await Task.find({
    orgId: res.locals.orgId,
    roleRequired: res.locals.role,
    status: { $in: ['ready', 'in_progress'] },
  }).populate('jobId').sort({ sequence: 1 })
  res.json(tasks)
})

// All tasks for a job
router.get('/job/:jobId', requireAuth, async (req, res) => {
  const tasks = await Task.find({ jobId: req.params.jobId, orgId: res.locals.orgId })
    .sort({ sequence: 1 })
  res.json(tasks)
})

// Start a task
router.post('/:id/start', requireAuth, async (req, res) => {
  try {
    await startTask(req.params.id, res.locals.uid, req.body.userName || '')
    res.json({ ok: true })
  } catch (err: any) {
    res.status(400).json({ error: err.message })
  }
})

// Complete a task
router.post('/:id/complete', requireAuth, async (req, res) => {
  try {
    await completeTask(req.params.id, req.body.completionData || {}, res.locals.uid, req.body.userName || '')
    res.json({ ok: true })
  } catch (err: any) {
    res.status(400).json({ error: err.message })
  }
})

export default router
```

- [ ] **Step 3: Wire routes into `backend/src/index.ts`**

Add after existing route:
```typescript
import jobsRouter from './routes/jobs'
import tasksRouter from './routes/tasks'

app.use('/api/jobs', jobsRouter)
app.use('/api/tasks', tasksRouter)
```

- [ ] **Step 4: Test with curl**

First get a Firebase token (from browser dev tools after login, run `await firebase.auth().currentUser.getIdToken()` in console). Then:

```bash
TOKEN="your-token-here"

# Create a job
curl -X POST http://localhost:4000/api/jobs \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"product":"Ragi Flour","productCategory":"flour","qty":100,"unit":"kg","deliveryDeadline":"2026-06-21T06:00:00Z","clientName":"FirstClub","grainVariety":"ragi"}'
```

Expected: JSON of created job with `_id`.

```bash
# Get tasks for that job
curl http://localhost:4000/api/tasks/job/JOB_ID_HERE \
  -H "Authorization: Bearer $TOKEN"
```

Expected: 28 tasks, first one `inv_receive_grain` with status `ready`.

- [ ] **Step 5: Commit**

```bash
git add . && git commit -m "feat: job creation and task routes"
```

---

## Week 2, Session 4: Task Queue UI

**Files:**
- Create: `frontend/src/api/client.ts`
- Create: `frontend/src/tasks/TaskQueue.tsx`
- Create: `frontend/src/tasks/TaskCard.tsx`
- Modify: `frontend/src/App.tsx`

- [ ] **Step 1: Create `frontend/src/api/client.ts`**

```typescript
import { auth } from '../firebase'

const BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000'

async function getToken() {
  const user = auth.currentUser
  if (!user) throw new Error('Not authenticated')
  return user.getIdToken()
}

export async function apiGet<T>(path: string): Promise<T> {
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    headers: { Authorization: `Bearer ${token}` }
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function apiPost<T>(path: string, body?: any): Promise<T> {
  const token = await getToken()
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}
```

- [ ] **Step 2: Create `frontend/src/tasks/TaskCard.tsx`**

```typescript
import { useState } from 'react'
import { apiPost } from '../api/client'
import { useAuth } from '../auth/AuthContext'

interface Task {
  _id: string
  taskType: string
  roleRequired: string
  status: string
  sequence: number
  jobId: any
  completionData: any
}

const TASK_DISPLAY: Record<string, string> = {
  inv_receive_grain: 'Receive Grain Delivery',
  qm_grain_inspection: 'Grain Inspection',
  miller_mill_setup: 'Mill Setup',
  miller_clean_mill_pre_run: 'Pre-Run Mill Clean',
  miller_trial_run: 'Trial Run (2kg)',
  qm_trial_psd_check: 'Trial PSD Check',
  miller_log_hopper_input: 'Log Hopper Input',
  miller_full_milling_run: 'Full Milling Run',
  miller_clean_mill_post_run: 'Post-Run Mill Clean',
  siever_sieve_setup: 'Sieve Setup',
  siever_confirm_mesh_fitted: 'Confirm Mesh Fitted',
  siever_clean_sieve_pre_run: 'Pre-Run Sieve Clean',
  siever_sieve_run: 'Sieve Run',
  siever_label_flour_drums: 'Label Flour Drums',
  siever_log_choker: 'Log Choker Output',
  qm_flour_moisture_test: 'Flour Moisture Test',
  siever_clean_sieve_post_run: 'Post-Run Sieve Clean',
  qm_qc_gate_1: 'QC Gate 1',
  packer_print_sample_pouches: 'Print Sample Pouches',
  packer_upload_sample_photo: 'Upload Pouch Photo',
  qm_review_batch_code_photo: 'Review Batch Code Photo',
  packer_code_all_pouches: 'Code All Pouches',
  packer_fill_pouches: 'Fill Pouches',
  packer_seal_pouches: 'Seal Pouches',
  qm_metal_detection: 'Metal Detection',
  qm_qc_gate_2: 'QC Gate 2',
  packer_box_and_carton: 'Box & Carton',
  dispatcher_dispatch: 'Dispatch',
}

export default function TaskCard({ task, onComplete }: { task: Task; onComplete: () => void }) {
  const { user } = useAuth()
  const [loading, setLoading] = useState(false)
  const [expanded, setExpanded] = useState(false)

  const product = task.jobId?.product || 'Unknown Product'
  const displayName = TASK_DISPLAY[task.taskType] || task.taskType

  const handleStart = async () => {
    setLoading(true)
    try {
      await apiPost(`/tasks/${task._id}/start`, { userName: user?.displayName })
      onComplete()
    } finally {
      setLoading(false)
    }
  }

  const handleTapDone = async () => {
    setLoading(true)
    try {
      await apiPost(`/tasks/${task._id}/complete`, {
        completionData: { method: 'tap_done' },
        userName: user?.displayName,
      })
      onComplete()
    } finally {
      setLoading(false)
    }
  }

  const statusColor = task.status === 'in_progress'
    ? 'border-l-orange-400 bg-orange-50'
    : 'border-l-blue-400 bg-white'

  return (
    <div className={`border-l-4 ${statusColor} rounded-lg p-4 shadow-sm`}>
      <div className="flex items-start justify-between" onClick={() => setExpanded(!expanded)}>
        <div>
          <p className="text-xs text-gray-400 mb-0.5">{product}</p>
          <p className="font-semibold text-gray-900">{displayName}</p>
          <span className={`inline-block mt-1 text-xs px-2 py-0.5 rounded-full ${
            task.status === 'in_progress' ? 'bg-orange-100 text-orange-700' : 'bg-blue-100 text-blue-700'
          }`}>
            {task.status === 'in_progress' ? 'In Progress' : 'Ready'}
          </span>
        </div>
        <span className="text-gray-300 text-lg">{expanded ? '▲' : '▼'}</span>
      </div>

      {expanded && (
        <div className="mt-4 space-y-2">
          {task.status === 'ready' && (
            <button
              onClick={handleStart}
              disabled={loading}
              className="w-full bg-blue-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
            >
              Start Task
            </button>
          )}
          {task.status === 'in_progress' && (
            <button
              onClick={handleTapDone}
              disabled={loading}
              className="w-full bg-green-600 text-white rounded-lg py-2.5 font-medium disabled:opacity-50"
            >
              Mark Done
            </button>
          )}
        </div>
      )}
    </div>
  )
}
```

- [ ] **Step 3: Create `frontend/src/tasks/TaskQueue.tsx`**

```typescript
import { useEffect, useState } from 'react'
import { apiGet } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import TaskCard from './TaskCard'

interface Task {
  _id: string
  taskType: string
  roleRequired: string
  status: string
  sequence: number
  jobId: any
  completionData: any
}

export default function TaskQueue() {
  const { user, logout } = useAuth()
  const [tasks, setTasks] = useState<Task[]>([])
  const [loading, setLoading] = useState(true)

  const fetchTasks = async () => {
    try {
      const data = await apiGet<Task[]>('/tasks/my')
      setTasks(data)
    } catch (err) {
      console.error(err)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchTasks()
    const interval = setInterval(fetchTasks, 30000)  // refresh every 30s
    return () => clearInterval(interval)
  }, [])

  if (loading) return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center">
      <p className="text-gray-400">Loading tasks...</p>
    </div>
  )

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="bg-white border-b px-4 py-3 flex items-center justify-between sticky top-0">
        <div>
          <p className="text-xs text-gray-400">MFlow</p>
          <p className="font-semibold text-gray-900">{user?.displayName}</p>
        </div>
        <button onClick={logout} className="text-sm text-gray-400">Sign out</button>
      </div>

      <div className="p-4 space-y-3">
        <h2 className="text-sm font-medium text-gray-500 uppercase tracking-wide">
          My Tasks ({tasks.length})
        </h2>

        {tasks.length === 0 && (
          <div className="text-center py-12">
            <p className="text-gray-400">No tasks assigned</p>
            <p className="text-sm text-gray-300 mt-1">Check back soon</p>
          </div>
        )}

        {tasks.map(task => (
          <TaskCard key={task._id} task={task} onComplete={fetchTasks} />
        ))}
      </div>
    </div>
  )
}
```

- [ ] **Step 4: Wire TaskQueue into App.tsx**

Replace `PlaceholderPage` for `/tasks` route:
```typescript
import TaskQueue from './tasks/TaskQueue'

// In Routes:
<Route path="/tasks" element={<ProtectedRoute><TaskQueue /></ProtectedRoute>} />
```

- [ ] **Step 5: Create a test job and verify**

Get your token, create a job via curl (from Session 3 step 4). Log in as `raja@millstory.in` (miller role). Should see `Mill Setup` task... wait, raja is miller but `inv_receive_grain` needs inventory_manager to complete first. The Miller's first ready task after grain inspection is `miller_mill_setup`.

Log in as `sonu@millstory.in` (supervisor role but also inventory_manager — you can add inventory_manager as secondary role or create a separate inventory_manager user). The `inv_receive_grain` task should appear.

- [ ] **Step 6: Commit**

```bash
git add . && git commit -m "feat: task queue UI with start and tap_done completion"
```

---

## Week 3, Sessions 1–4: Miller-Specific UI (Mill Check Alert)

This is the most critical feature. Plan for a full week (4 sessions).

**Session 1 goal:** Miller task cards show mill number + equipment details. Mill setup captures stone gap + RPM.

**Session 2 goal:** Full milling run starts 45-min timer stored in Firebase RTDB.

**Session 3 goal:** Mill check alert fires — audio + full-screen takeover. Miller logs temperature.

**Session 4 goal:** Multiple machines tracked simultaneously in status bar.

*(Detailed steps for Week 3 will be written as a continuation of this plan. Each session follows the same pattern: create/modify files → test → commit.)*

---

## Continuing This Plan

This plan covers Weeks 1–2 in full detail (8 sessions, ~16 hours of work).

Weeks 3–8 follow the same granularity. Save this file and continue from Week 3, Session 1 in the next planning session.

**Next sessions to plan:**
- Week 3: Miller UI complete (mill check alert, multi-machine status bar)
- Week 4: Siever + QM flows (grain inspection form, QC Gate 1)
- Week 5: Packer (batch code photo loop) + QC Gate 2 + Dispatch
- Week 6: Ops Manager (job creation UI, job list)
- Week 7: Inventory Manager + basic FCM notifications
- Week 8: Deploy to Firebase Hosting, test with real team, fix critical bugs
