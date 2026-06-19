import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { AuthProvider, useAuth } from './auth/AuthContext'
import LoginPage from './auth/LoginPage'
import ProtectedRoute from './auth/ProtectedRoute'
import TaskQueue from './tasks/TaskQueue'
import ProductConfigPage from './config/ProductConfigPage'
import SystemAdminPage from './admin/SystemAdminPage'
import StockView from './stock/StockView'
import CreateJobPage from './jobs/CreateJobPage'
import SkuCatalogPage from './catalog/SkuCatalogPage'
import PoUploadPage from './po/PoUploadPage'
import PoReviewPage from './po/PoReviewPage'
import MaterialsView from './materials/MaterialsView'
import MaterialsConfigPage from './materials/MaterialsConfigPage'
import MaterialPoPage from './materials/MaterialPoPage'
import ExpiredPosPage from './po/ExpiredPosPage'
import PoMonitorPage from './po/PoMonitorPage'
import CompanyProfilePage from './company/CompanyProfilePage'
import UsersAdminPage from './admin/UsersAdminPage'

function RoleRouter() {
  const { user } = useAuth()
  if (!user) return null
  const roleRoutes: Record<string, string> = {
    plant_manager: '/admin',
    ops_manager: '/ops',
    quality_manager: '/tasks',
    supervisor: '/tasks',
    inventory_manager: '/tasks',
    miller: '/tasks',
    siever: '/tasks',
    packer: '/tasks',
    dispatcher: '/tasks',
  }
  return <Navigate to={roleRoutes[user.primaryRole] || '/tasks'} replace />
}

function PlaceholderPage({ title }: { title: string }) {
  const { user, logout } = useAuth()
  return (
    <div className="min-h-screen bg-gray-50 p-6">
      <div className="flex justify-between items-center mb-6">
        <h1 className="text-xl font-bold">{title}</h1>
        <button onClick={logout} className="text-sm text-gray-500">Sign out</button>
      </div>
      <p className="text-gray-400">Logged in as {user?.email} ({user?.roles.join(', ')})</p>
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
          <Route path="/tasks" element={<ProtectedRoute><TaskQueue /></ProtectedRoute>} />
          <Route path="/ops" element={<ProtectedRoute><PlaceholderPage title="Ops Manager" /></ProtectedRoute>} />
          <Route path="/quality" element={<ProtectedRoute><PlaceholderPage title="Quality Manager" /></ProtectedRoute>} />
          <Route path="/supervisor" element={<ProtectedRoute><PlaceholderPage title="Supervisor" /></ProtectedRoute>} />
          <Route path="/inventory" element={<ProtectedRoute><PlaceholderPage title="Inventory Manager" /></ProtectedRoute>} />
          <Route path="/dashboard" element={<ProtectedRoute><PlaceholderPage title="Plant Manager Dashboard" /></ProtectedRoute>} />
          <Route path="/config" element={<ProtectedRoute><ProductConfigPage /></ProtectedRoute>} />
          <Route path="/admin" element={<ProtectedRoute><SystemAdminPage /></ProtectedRoute>} />
          <Route path="/admin/users" element={<ProtectedRoute><UsersAdminPage /></ProtectedRoute>} />
          <Route path="/stock" element={<ProtectedRoute><StockView /></ProtectedRoute>} />
          <Route path="/jobs/new" element={<ProtectedRoute><CreateJobPage /></ProtectedRoute>} />
          <Route path="/sku-catalog" element={<ProtectedRoute><SkuCatalogPage /></ProtectedRoute>} />
          <Route path="/po" element={<ProtectedRoute><PoUploadPage /></ProtectedRoute>} />
          <Route path="/po/review/:id" element={<ProtectedRoute><PoReviewPage /></ProtectedRoute>} />
          <Route path="/po/expired" element={<ProtectedRoute><ExpiredPosPage /></ProtectedRoute>} />
          <Route path="/po/monitor" element={<ProtectedRoute><PoMonitorPage /></ProtectedRoute>} />
          <Route path="/materials" element={<ProtectedRoute><MaterialsView /></ProtectedRoute>} />
          <Route path="/materials/config" element={<ProtectedRoute><MaterialsConfigPage /></ProtectedRoute>} />
          <Route path="/materials/po" element={<ProtectedRoute><MaterialPoPage /></ProtectedRoute>} />
          <Route path="/company" element={<ProtectedRoute><CompanyProfilePage /></ProtectedRoute>} />
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  )
}
