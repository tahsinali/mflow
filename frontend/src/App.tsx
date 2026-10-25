import { lazy, Suspense } from 'react'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { AuthProvider, useAuth } from './auth/AuthContext'
import LoginPage from './auth/LoginPage'
import ChangePasswordPage from './auth/ChangePasswordPage'
import ProtectedRoute from './auth/ProtectedRoute'
import TaskQueue from './tasks/TaskQueue'
import AllTasksPage from './tasks/AllTasksPage'
import ProductConfigPage from './config/ProductConfigPage'
import SystemAdminPage from './admin/SystemAdminPage'
import StockView from './stock/StockView'
import StockAlertsPage from './stock/StockAlertsPage'
import JobsPage from './jobs/JobsPage'
import SkuCatalogPage from './catalog/SkuCatalogPage'
import PoUploadPage from './po/PoUploadPage'
import PoReviewPage from './po/PoReviewPage'
// Code-split: the charts pages pull in Recharts (~250KB), kept out of the main bundle.
const PoListPage = lazy(() => import('./po/PoListPage'))
const MaterialsAnalyticsPage = lazy(() => import('./materials/MaterialsAnalyticsPage'))
const ChannelSalesPage = lazy(() => import('./channelsales/ChannelSalesPage'))
const TaskPlannerPage = lazy(() => import('./planner/TaskPlannerPage'))
const MyDayPage = lazy(() => import('./planner/MyDayPage'))
const RhythmPage = lazy(() => import('./planner/RhythmPage'))
import MaterialsView from './materials/MaterialsView'
import MaterialsConfigPage from './materials/MaterialsConfigPage'
import RaiseApprovePoPage from './po/RaiseApprovePoPage'
import ConsumablesPage from './consumables/ConsumablesPage'
import MyCompliancePage from './compliance/MyCompliancePage'
import ComplianceRegisterPage from './compliance/ComplianceRegisterPage'
import ComplianceSetupPage from './compliance/ComplianceSetupPage'
import ComplianceDashboardPage from './compliance/ComplianceDashboardPage'
import IncidentReportPage from './incidents/IncidentReportPage'
import IncidentsPage from './incidents/IncidentsPage'
import ReimbursementsPage from './accounts/ReimbursementsPage'
import ExpensesPage from './accounts/ExpensesPage'
import ClientSetupPage from './company/ClientSetupPage'
import RawMaterialsConfigPage from './rawmaterials/RawMaterialsConfigPage'
import RawMaterialsStockPage from './rawmaterials/RawMaterialsStockPage'
import VendorInvoiceUploadPage from './rawmaterials/VendorInvoiceUploadPage'
import VendorInvoiceReviewPage from './rawmaterials/VendorInvoiceReviewPage'
import PackingInvoiceUploadPage from './materials/PackingInvoiceUploadPage'
import PackingInvoiceReviewPage from './materials/PackingInvoiceReviewPage'
import ExpiredPosPage from './po/ExpiredPosPage'
import PoMonitorPage from './po/PoMonitorPage'
import PoProgressPage from './po/PoProgressPage'
import DemandDashboardPage from './po/DemandDashboardPage'
import FinishedGoodsStockPage from './finishedgoods/FinishedGoodsStockPage'
import FinishedGoodsValuePage from './finishedgoods/FinishedGoodsValuePage'
import CompanyProfilePage from './company/CompanyProfilePage'
import UsersAdminPage from './admin/UsersAdminPage'
import EmployeesPage from './hr/EmployeesPage'
import HolidaysPage from './hr/HolidaysPage'
import LeavePage from './hr/LeavePage'
import VendorsPage from './vendors/VendorsPage'
import CashFlowPage from './accounts/CashFlowPage'
import BankStatementsPage from './accounts/BankStatementsPage'
import HeldJobsPage from './jobs/HeldJobsPage'
import MakeupJobsPage from './jobs/MakeupJobsPage'
import DiscrepanciesPage from './challans/DiscrepanciesPage'
import SalesOrderDispatcherPage from './challans/SalesOrderDispatcherPage'
import B2bBillingPage from './billing/B2bBillingPage'
import CreditNotesPage from './creditnotes/CreditNotesPage'
import PaymentsPage from './payments/PaymentsPage'
import PoDispatchDetailPage from './challans/PoDispatchDetailPage'
import GrnUploadFormPage from './challans/GrnUploadFormPage'
import TracePage from './trace/TracePage'
import QualityDashboardPage from './quality/QualityDashboardPage'
import QualitySpecsPage from './quality/QualitySpecsPage'
import LabReportsPage from './quality/LabReportsPage'
import LabOrdersPage from './quality/LabOrdersPage'
import GrainInspectionQueuePage from './quality/GrainInspectionQueuePage'
import WatchTowerPage from './watchtower/WatchTowerPage'
import DailyReviewPage from './dailyreview/DailyReviewPage'
import WorkHistoryPage from './workhistory/WorkHistoryPage'
import ProductivityTrendPage from './productivity/ProductivityTrendPage'
import DurationConfigPage from './watchtower/DurationConfigPage'
import RateReportPage from './watchtower/RateReportPage'
import InventoryValuationPage from './inventory/InventoryValuationPage'
import FlagsPage from './flags/FlagsPage'
import AllTodosPage from './todos/AllTodosPage'
import LaunchesPage from './launches/LaunchesPage'
import ProfitLossPage from './reports/ProfitLossPage'
import SkuProfitPage from './reports/SkuProfitPage'
import CashFlowStatementPage from './reports/CashFlowStatementPage'
import PunchPage from './attendance/PunchPage'
import AttendanceReviewPage from './attendance/AttendanceReviewPage'
import AttendanceQueuePage from './attendance/AttendanceQueuePage'
import MonthGridPage from './payroll/MonthGridPage'
import OvertimePage from './payroll/OvertimePage'
import PayoutPage from './payroll/PayoutPage'
import AdvancesPage from './payroll/AdvancesPage'
import MyWagePage from './payroll/MyWagePage'
import { MY_WAGE_ENABLED } from './nav/navItems'
import MillingPlanPage from './pages/MillingPlanPage'
import ProductionRun from './pages/ProductionRun'
import FlourQcQueue from './pages/FlourQcQueue'
import FlourHeld from './pages/FlourHeld'
import AppShell from './components/AppShell'
import { landingFor } from './nav/roleLanding'

function RoleRouter() {
  const { user } = useAuth()
  if (!user) return null
  return <Navigate to={landingFor(user.primaryRole)} replace />
}

export default function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          {/* Layout route: every protected page is wrapped by the AppShell (drawer + top bar). */}
          <Route element={<ProtectedRoute><AppShell /></ProtectedRoute>}>
            <Route path="/" element={<RoleRouter />} />
            <Route path="/tasks" element={<TaskQueue />} />
            {/* Every role, no gating — reached from the drawer footer, not from navItems. */}
            <Route path="/change-password" element={<ChangePasswordPage />} />
            <Route path="/tasks/all" element={<AllTasksPage />} />
            <Route path="/todos/all" element={<AllTodosPage />} />
            <Route path="/launches" element={<LaunchesPage />} />
            {/* Empty role landings → redirect to each role's best existing page. */}
            <Route path="/ops" element={<Navigate to="/po/monitor" replace />} />
            <Route path="/quality" element={<QualityDashboardPage />} />
            <Route path="/quality/inspection" element={<GrainInspectionQueuePage />} />
            <Route path="/quality/specs" element={<QualitySpecsPage />} />
            <Route path="/quality/lab-reports" element={<LabReportsPage />} />
            <Route path="/quality/lab-orders" element={<LabOrdersPage />} />
            <Route path="/supervisor" element={<Navigate to="/tasks" replace />} />
            <Route path="/inventory" element={<Navigate to="/stock" replace />} />
            <Route path="/dashboard" element={<Navigate to="/admin" replace />} />
            <Route path="/intermediate-goods/config" element={<ProductConfigPage />} />
            <Route path="/config" element={<Navigate to="/intermediate-goods/config" replace />} />
            <Route path="/admin" element={<SystemAdminPage />} />
            <Route path="/admin/users" element={<UsersAdminPage />} />
            <Route path="/vendors" element={<VendorsPage />} />
            <Route path="/accounts" element={<CashFlowPage />} />
            <Route path="/bank-statements" element={<BankStatementsPage />} />
            <Route path="/stock" element={<StockView />} />
            <Route path="/stock-alerts" element={<StockAlertsPage />} />
            <Route path="/jobs" element={<JobsPage />} />
            <Route path="/jobs/held" element={<HeldJobsPage />} />
            <Route path="/jobs/makeup" element={<MakeupJobsPage />} />
            <Route path="/finished-goods/config" element={<SkuCatalogPage />} />
            <Route path="/sku-catalog" element={<Navigate to="/finished-goods/config" replace />} />
            <Route path="/po" element={<PoUploadPage />} />
            <Route path="/po/list" element={<Suspense fallback={<div className="p-4 text-sm text-ink-soft">Loading…</div>}><PoListPage /></Suspense>} />
            <Route path="/po/review/:id" element={<PoReviewPage />} />
            <Route path="/po/expired" element={<ExpiredPosPage />} />
            <Route path="/po/monitor" element={<PoMonitorPage />} />
            <Route path="/po/progress" element={<PoProgressPage />} />
            <Route path="/demand" element={<DemandDashboardPage />} />
            <Route path="/materials" element={<MaterialsView />} />
            <Route path="/materials/config" element={<MaterialsConfigPage />} />
            <Route path="/purchasing" element={<RaiseApprovePoPage />} />
            <Route path="/materials-analytics" element={<Suspense fallback={<div className="p-4 text-sm text-ink-soft">Loading…</div>}><MaterialsAnalyticsPage /></Suspense>} />
            <Route path="/channel-sales" element={<Suspense fallback={<div className="p-4 text-sm text-ink-soft">Loading…</div>}><ChannelSalesPage /></Suspense>} />
            <Route path="/consumables" element={<ConsumablesPage />} />
            <Route path="/compliance" element={<MyCompliancePage />} />
            <Route path="/compliance/mine" element={<MyCompliancePage />} />
            <Route path="/attendance" element={<PunchPage />} />
            <Route path="/attendance/review" element={<AttendanceReviewPage />} />
            <Route path="/attendance/queue" element={<AttendanceQueuePage />} />
            <Route path="/payroll/month" element={<MonthGridPage />} />
            <Route path="/payroll/overtime" element={<OvertimePage />} />
            <Route path="/payroll/payout" element={<PayoutPage />} />
            <Route path="/payroll/advances" element={<AdvancesPage />} />
            {/* The worker's own pay. Self-only: the endpoint reads the caller's token and takes
                no userId, so there is no route shape that shows anyone else's wage.
                Withheld while floor logins are shared — being the right token for the WRONG person
                is the one thing self-only cannot defend against. Flip MY_WAGE_ENABLED (nav + the
                backend gate in routes/payroll.ts) to restore. */}
            {MY_WAGE_ENABLED && <Route path="/my-wage" element={<MyWagePage />} />}
            <Route path="/incidents" element={<IncidentsPage />} />
            <Route path="/incidents/report" element={<IncidentReportPage />} />
            <Route path="/reimbursements" element={<ReimbursementsPage />} />
            <Route path="/expenses" element={<ExpensesPage />} />
            <Route path="/clients" element={<ClientSetupPage />} />
            <Route path="/compliance/maintenance" element={<ComplianceRegisterPage type="maintenance" />} />
            <Route path="/compliance/hygiene" element={<ComplianceRegisterPage type="hygiene" />} />
            <Route path="/compliance/pest" element={<ComplianceRegisterPage type="pest" />} />
            <Route path="/compliance/general" element={<ComplianceRegisterPage type="general" />} />
            <Route path="/compliance/setup" element={<ComplianceSetupPage />} />
            {/* Folded into My Upkeep — redirect any bookmarked link. */}
            <Route path="/compliance/verify" element={<Navigate to="/compliance/mine" replace />} />
            <Route path="/compliance/dashboard" element={<ComplianceDashboardPage />} />
            <Route path="/raw-materials" element={<RawMaterialsStockPage />} />
            <Route path="/finished-goods" element={<FinishedGoodsStockPage />} />
            <Route path="/finished-goods/value" element={<FinishedGoodsValuePage />} />
            <Route path="/raw-materials/config" element={<RawMaterialsConfigPage />} />
            <Route path="/intermediate-materials/config" element={<RawMaterialsConfigPage scope="intermediate" />} />
            <Route path="/raw-materials/invoices" element={<VendorInvoiceUploadPage />} />
            <Route path="/raw-materials/invoices/review/:id" element={<VendorInvoiceReviewPage />} />
            <Route path="/materials/invoices" element={<PackingInvoiceUploadPage />} />
            <Route path="/materials/invoices/review/:id" element={<PackingInvoiceReviewPage />} />
            <Route path="/inventory/valuation" element={<InventoryValuationPage />} />
            <Route path="/company" element={<CompanyProfilePage />} />
            <Route path="/dispatch/discrepancies" element={<DiscrepanciesPage />} />
            <Route path="/dispatch-history" element={<Navigate to="/sales-order-dispatcher" replace />} />
            <Route path="/sales-order-dispatcher" element={<SalesOrderDispatcherPage />} />
            <Route path="/b2b-billing" element={<B2bBillingPage />} />
            <Route path="/credit-notes" element={<CreditNotesPage />} />
            <Route path="/payments" element={<PaymentsPage />} />
            <Route path="/sales-order-dispatcher/dispatch" element={<PoDispatchDetailPage />} />
            <Route path="/po-ledger" element={<Navigate to="/sales-order-dispatcher" replace />} />
            <Route path="/dispatch/grn" element={<Navigate to="/sales-order-dispatcher" replace />} />
            <Route path="/upload-grn" element={<GrnUploadFormPage />} />
            <Route path="/dispatch/grn-upload" element={<Navigate to="/upload-grn" replace />} />
            <Route path="/trace" element={<TracePage />} />
            <Route path="/trace/:code" element={<TracePage />} />
            <Route path="/daily-review" element={<DailyReviewPage />} />
            <Route path="/work-history" element={<WorkHistoryPage />} />
            <Route path="/productivity-trend" element={<ProductivityTrendPage />} />
            <Route path="/watchtower" element={<WatchTowerPage />} />
            <Route path="/watchtower/durations" element={<DurationConfigPage />} />
            <Route path="/watchtower/rates" element={<RateReportPage />} />
            <Route path="/flags" element={<FlagsPage />} />
            <Route path="/reports/mis" element={<ProfitLossPage />} />
            <Route path="/reports/sku-profit" element={<SkuProfitPage />} />
            <Route path="/reports/cash-flow" element={<CashFlowStatementPage />} />
            {/* Wages page retired — rate-editing folded into Employees. Redirect any bookmarked link. */}
            <Route path="/reports/wages" element={<Navigate to="/hr/employees" replace />} />
            <Route path="/hr/employees" element={<EmployeesPage />} />
            <Route path="/hr/holidays" element={<HolidaysPage />} />
            <Route path="/hr/leave" element={<LeavePage />} />
            <Route path="/plan" element={<MillingPlanPage />} />
            <Route path="/task-planner" element={<Suspense fallback={<div className="p-4 text-sm text-ink-soft">Loading…</div>}><TaskPlannerPage /></Suspense>} />
            <Route path="/task-planner/rhythm" element={<Suspense fallback={<div className="p-4 text-sm text-ink-soft">Loading…</div>}><RhythmPage /></Suspense>} />
            <Route path="/my-day" element={<Suspense fallback={<div className="p-4 text-sm text-ink-soft">Loading…</div>}><MyDayPage /></Suspense>} />
            <Route path="/production/run" element={<ProductionRun />} />
            <Route path="/production/qc-queue" element={<FlourQcQueue />} />
            <Route path="/production/held" element={<FlourHeld />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  )
}
