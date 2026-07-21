import { Contact } from 'lucide-react'

// Stub — client master (the sell-side counterpart to Vendors), pulled out of Company Admin.
export default function ClientSetupPage() {
  return (
    <div className="max-w-2xl mx-auto px-4 py-5">
      <h1 className="text-xl font-bold mb-1">Client Setup</h1>
      <p className="text-sm text-gray-500 mb-8">
        Manage the clients you sell to — the sell-side counterpart to Vendors.
      </p>
      <div className="text-center py-16 text-gray-400 border border-dashed border-gray-200 rounded-lg">
        <Contact className="w-10 h-10 mx-auto mb-3 opacity-40" />
        <div className="text-sm">Coming soon.</div>
      </div>
    </div>
  )
}
