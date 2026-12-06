// Served by the app on http://127.0.0.1 (same site as the editor → one WebKit process); the token
// comes from the page's meta tag. Falls back to Tauri IPC when opened as a bundled page.
const uiToken = document.querySelector('meta[name=ui-token]')?.content
// Over http this page is remote content without IPC rights (Tauri still injects its globals, so
// never use them here): talk to the app's loopback start-page server instead.
const remote = location.protocol === 'http:'
const invoke = (cmd, args) =>
  !remote
    ? window.__TAURI_INTERNALS__.invoke(cmd, args)
    : fetch('/api/' + cmd, { method: cmd === 'get_state' ? 'GET' : 'POST', headers: { 'x-ui-token': uiToken } }).then(r => (r.status === 200 ? r.json() : null))
const report = msg => (remote ? fetch('/api/report', { method: 'POST', headers: { 'x-ui-token': uiToken }, body: String(msg) }) : invoke('report_error', { message: String(msg) })).catch(() => {})
window.addEventListener('error', e => report('loading: ' + e.message))
window.addEventListener('unhandledrejection', e => report('loading: ' + (e.reason?.message ?? e.reason)))
const $ = id => document.getElementById(id)
$('settings').onclick = () => (remote ? invoke('settings') : (location.href = 'settings.html?from=loading'))
$('signin').onclick = () => invoke('sign_in')
$('retry').onclick = () => invoke('restart_local_server')
$('log').onclick = () => invoke('show_log')
async function tick() {
  try {
    const s = await invoke('get_state')
    const srv = s.server || {}
    const st = srv.state || 'starting'
    $('msg').textContent = {
      starting: 'Starting the local Cloudleaf server…',
      running: 'Opening the editor…',
      'needs-signin': 'Sign in to finish setting up',
      'needs-setup': 'Welcome to Cloudleaf',
      error: 'The local server could not start',
    }[st] || 'Starting…'
    $('detail').textContent = srv.message || ''
    $('line').querySelector('.spinner').hidden = !(st === 'starting' || st === 'running' || st === '')
    $('signin').hidden = st !== 'needs-signin'
    $('settings').textContent = st === 'needs-setup' ? 'Set Up…' : 'Settings…'
    $('retry').hidden = $('log').hidden = st !== 'error'
    if (st === 'running' && srv.url && !location.href.startsWith(srv.url)) location.href = srv.url + '/project'
  } catch (e) {
    report('loading: ' + e) // logged for diagnosis; the page keeps polling and stays clean
  }
}
tick()
setInterval(tick, 1000)
