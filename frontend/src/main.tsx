import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import './index.css'

// A tab opened before a deploy still asks for the OLD lazy page files (RhythmPage-<oldhash>.js), which no longer exist —
// Hosting answers with index.html, the import fails and the page hangs on "Loading…" (Tahsin 2026-10-21, Rhythm page).
// Reload once to pick up the new build. The flag stops a reload loop if the file is genuinely broken.
window.addEventListener('vite:preloadError', e => {
  let reloaded = false
  try { reloaded = sessionStorage.getItem('chunk-reload') === '1'; sessionStorage.setItem('chunk-reload', '1') } catch { /* storage blocked */ }
  if (reloaded) return
  e.preventDefault()
  window.location.reload()
})
// A page that loaded fine clears the flag, so the next deploy can reload again.
window.addEventListener('load', () => setTimeout(() => { try { sessionStorage.removeItem('chunk-reload') } catch { /* storage blocked */ } }, 10_000))

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
