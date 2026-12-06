const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args)
const $ = id => document.getElementById(id)
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const time = ms => (ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—')
const report = msg => window.__TAURI_INTERNALS__.invoke('report_error', { message: String(msg) }).catch(() => {})
const act = (p) => p.catch(e => { $('err').textContent = String(e); report('settings: ' + e) })
window.addEventListener('error', e => report('settings: ' + e.message))
window.addEventListener('unhandledrejection', e => report('settings: ' + (e.reason?.message ?? e.reason)))
let state = null
let filled = false
let wizardShown = false

if (new URLSearchParams(location.search).get('from') === 'loading') {
  $('back').hidden = false
  $('back').onclick = () => (location.href = 'loading.html')
}

function dot(el, s) {
  el.className = 'dot ' + ({ synced: 'ok', running: 'ok', syncing: 'busy', starting: 'busy', waiting: 'busy', error: 'bad', signin: 'bad', 'needs-signin': 'bad', offline: '' }[s] ?? '')
}
const pairText = p => ({
  synced: `Up to date · last sync ${time(p.lastSync)}`, syncing: 'Syncing…', offline: 'Offline — changes are queued and sync when you are back online',
  signin: 'Sign-in needed — local editing continues', paused: 'Paused', off: p.message || 'Off', waiting: 'Waiting for the local server', error: `Error: ${p.message || ''}`,
}[p.state] || p.message || '—')

const mb = b => (b / 1e6 >= 1000 ? (b / 1e9).toFixed(1) + ' GB' : Math.round(b / 1e6) + ' MB')
function renderCompile(c) {
  for (const r of document.querySelectorAll('input[name=engine]')) r.checked = r.value === c.engine
  const tl = c.texlive?.state
  const avail = [c.native ? 'TeX Live 2025 ✓' : 'TeX Live not installed', c.docker ? 'Docker ✓' : c.dockerInstalled ? 'Docker not running' : 'no Docker', c.cloud ? 'Cloud ✓' : 'Cloud: not signed in']
  const last = c.runner?.lastEngine ? ` · last compile: ${c.runner.lastEngine}, ${c.runner.lastStatus}, ${(c.runner.lastMs / 1000).toFixed(1)} s` : ''
  $('engineInfo').textContent = `Auto = TeX Live on this Mac, else Docker (never the cloud). ${avail.join(' · ')}${last}${c.runner?.message ? ' · ' + c.runner.message : ''}`
  $('tlLine').textContent =
    tl === 'installed' ? `TeX Live ${c.texlive.version} installed in ${c.texliveRoot}` :
    tl === 'partial' ? `TeX Live install incomplete (${c.texlive.reason}) — resume it:` :
    `Same TeX Live 2025 as the cloud compiler, run natively (no Docker). Download ≈ ${mb(c.downloadBytes)}, disk ≈ ${mb(c.diskBytes)}.`
  $('tlInstall').hidden = tl === 'installed'
  $('tlInstall').disabled = c.installing
  $('tlInstall').textContent = tl === 'partial' ? 'Resume Install' : 'Install TeX Live 2025'
  const m = c.msFonts
  $('msf').hidden = !m || tl !== 'installed'
  if (m) {
    const legacy = m.installed && !m.acceptedAt
    $('msfLegacyRow').hidden = !legacy
    $('msfAcceptRow').hidden = m.installed
    $('msfInstall').disabled = c.msFontsInstalling || !$('msfAccept').checked
    $('msfRemove').hidden = !m.installed
    $('msfStatus').textContent = c.msFontsError ? 'Font install failed: ' + c.msFontsError :
      c.msFontsInstalling ? 'Installing the Microsoft core fonts…' :
      m.installed ? `Microsoft core fonts installed${m.acceptedAt ? ' (EULA accepted ' + new Date(m.acceptedAt).toLocaleDateString() + ')' : ''}.` :
      'Using Liberation for Arial, Times New Roman and Courier New.'
  }
  const p = c.progress
  $('tlProgress').textContent = c.installError ? 'Install failed: ' + c.installError :
    c.installing && p ? `${p.phase}: ${p.total ? Math.round((100 * p.done) / p.total) + '% ' : ''}${p.item || ''}` : ''
}

function render() {
  const s = state, cfg = s.config, st = s.status, srv = s.server
  renderCompile(s.compile)
  if (!cfg.setupDone && !wizardShown) {
    wizardShown = true
    $('wizard').hidden = false
    $('wzCloud').checked = cfg.sync.cloudSync
    $('wzCloudUrl').value = cfg.sync.cloudUrl || ''
    $('wzCloudRow').hidden = !$('wzCloud').checked
    $('wzPreset').innerHTML = s.storagePresets.map(p => `<option value="${esc(p.path)}">${esc(p.label)} — ${esc(p.path)}</option>`).join('')
  }
  if ($('preset').options.length === 1) $('preset').innerHTML += s.storagePresets.map(p => `<option value="${esc(p.path)}">${esc(p.label)} — ${esc(p.path)}</option>`).join('')
  const summary = st.cloud && st.mirror ? `${cfg.sync.paused ? 'Sync paused · ' : ''}${st.cloudUser ? 'Cloud account: ' + st.cloudUser : ''}` : ''
  $('summary').textContent = summary
  $('pause').textContent = cfg.sync.paused ? 'Resume' : 'Pause'
  // server
  dot($('srvdot'), srv.state)
  $('srvline').textContent = { running: `Running at ${srv.url}${srv.containers ? ' · compiling with Docker' : ''}`, starting: 'Starting…', error: 'Not running', 'needs-signin': 'Waiting for the first sign-in' }[srv.state] || '—'
  $('srvmsg').textContent = srv.message || ''
  // cloud
  dot($('clouddot'), st.cloud.state)
  $('cloudline').textContent = cfg.sync.cloudSync ? pairText(st.cloud) + (s.loginExpires ? ` · login valid until ${new Date(s.loginExpires).toLocaleString()}` : '') : 'Off'
  $('signout').disabled = !s.signedIn
  // mirror
  dot($('mirrordot'), st.mirror.state)
  $('mirrorline').textContent = pairText(st.mirror)
  $('root').textContent = cfg.sync.mirrorRoot || 'No folder chosen'
  $('openroot').disabled = $('clearroot').disabled = !cfg.sync.mirrorRoot
  if (!filled) {
    $('cloudUrl').value = cfg.sync.cloudUrl
    $('ownerEmail').value = cfg.ownerEmail || ''
    $('cloudSync').checked = cfg.sync.cloudSync
    $('mirrorAll').checked = cfg.sync.mirrorAll
    $('launchAtLogin').checked = cfg.launchAtLogin
    $('repoPath').value = cfg.repoPath || ''
    $('repoPath').placeholder = s.builtInServer ? '' : s.repoDefault
    $('repoMode').textContent = s.builtInServer ? 'the server built into the app' : 'the checkout this app was built from'
    $('version').textContent = `Cloudleaf ${s.version}`
    filled = true
  }
  // projects
  const rows = [...st.projects].sort((a, b) => a.name.localeCompare(b.name)).map(p => {
    const mirrorOn = cfg.sync.mirrorProjects[p.id] ?? cfg.sync.mirrorAll
    const cloudOn = !cfg.sync.cloudExcluded.includes(p.id)
    const where = [p.inLocal ? 'local' : null, p.inCloud ? 'cloud' : null].filter(Boolean).join(' + ')
    const pend = (p.pending || []).map(x => `<div class="pending"><b>${x.count} deletions held</b> (${esc(x.pair)} → ${esc(x.target)}): ${x.sample.map(esc).join(', ')}${x.count > x.sample.length ? '…' : ''}
      <div class="row"><button data-approve="${p.id}" class="primary">Allow deletions</button><span class="muted">or restore the files and Sync Now</span></div></div>`).join('')
    const err = p.error ? `<div class="bad">${esc(p.error)}</div><button data-reset="${p.id}">Re-download folder</button>` : ''
    const linked = cfg.sync.linkedFolders?.[p.id] ? `<div class="muted">synced in place · <a href="#" data-unlink="${p.id}">stop syncing this folder</a></div>` : ''
    return `<tr><td><b>${esc(p.name)}</b><div class="muted">${esc(where)}</div>${p.folder ? `<div class="path"><a href="#" data-open="${esc(p.folder)}">${esc(p.folder)}</a></div>` : ''}</td>
      <td><input type="checkbox" data-cloud="${p.id}" ${cloudOn ? 'checked' : ''}></td>
      <td><input type="checkbox" data-mirror="${p.id}" ${mirrorOn ? 'checked' : ''} ${cfg.sync.mirrorRoot ? '' : 'disabled'}></td>
      <td><input type="checkbox" data-shell="${p.id}" title="Allow shell escape (\\write18): lets this project's documents run commands on this Mac" ${(s.compile?.shellEscape || []).includes(p.id) ? 'checked' : ''}></td>
      <td>${p.lastSync ? 'synced ' + time(p.lastSync) : '<span class="muted">—</span>'}${linked}${pend}${err}</td></tr>`
  })
  $('projects').innerHTML = rows.join('') || '<tr><td colspan="5" class="muted">No projects yet.</td></tr>'
  $('conflicts').innerHTML = st.conflicts.length
    ? st.conflicts.slice().reverse().map(c => `<div><b>${esc(c.project)}</b> — ${esc(c.path)}: your version kept as <span class="path">${esc(c.copy)}</span> <span class="muted">${time(c.at)}</span></div>`).join('')
    : '<span class="muted">None. When the same file changes in two places, the cloud version stays and the other is kept as “name (conflict date).ext”.</span>'
  $('activity').textContent = st.activity.slice(-40).join('\n') || 'Nothing yet.'
}

async function refresh() {
  try {
    state = await invoke('get_state')
    render()
    $('err').textContent = ''
  } catch (e) {
    $('err').textContent = String(e)
    report('settings: ' + e)
  }
}

document.addEventListener('click', e => {
  const t = e.target
  if (t.dataset.approve) act(invoke('approve', { project: t.dataset.approve })).then(refresh)
  if (t.dataset.reset && confirm('Forget the sync state of this folder and re-download it from Cloudleaf? Files already in the folder are merged, never deleted.')) act(invoke('reset_mirror', { project: t.dataset.reset }))
  if (t.dataset.open) { e.preventDefault(); act(invoke('open_folder', { path: t.dataset.open })) }
  if (t.dataset.unlink) { e.preventDefault(); act(invoke('unlink_folder', { project: t.dataset.unlink })).then(refresh) }
})
document.addEventListener('change', e => {
  const t = e.target
  if (t.name === 'engine') act(invoke('set_compile_engine', { engine: t.value })).then(refresh)
  if (t.dataset.mirror) act(invoke('set_project', { id: t.dataset.mirror, mirror: t.checked, cloud: null })).then(refresh)
  if (t.dataset.cloud) act(invoke('set_project', { id: t.dataset.cloud, cloud: t.checked, mirror: null })).then(refresh)
  if (t.dataset.shell) {
    if (t.checked && !confirm('Allow shell escape for this project?\n\nIts documents will be able to run any command on this Mac (\\write18), with your permissions. Needed for packages like minted or svg. Only turn this on for projects whose files you trust, including files from collaborators and cloud sync.')) { t.checked = false; return }
    act(invoke('set_shell_escape', { project: t.dataset.shell, on: t.checked })).then(refresh)
  }
})
$('syncnow').onclick = () => act(invoke('sync_now'))
$('pause').onclick = () => act(invoke('set_paused', { paused: !state.config.sync.paused })).then(refresh)
$('openeditor').onclick = () => act(invoke('open_editor'))
$('restart').onclick = () => act(invoke('restart_local_server'))
$('log').onclick = () => act(invoke('show_log'))
$('signin').onclick = () => act(invoke('sign_in'))
$('signout').onclick = () => act(invoke('sign_out')).then(refresh)
$('savecloud').onclick = () => act(invoke('save_settings', { patch: { cloudUrl: $('cloudUrl').value, ownerEmail: $('ownerEmail').value, cloudSync: $('cloudSync').checked } }).then(() => { $('err').textContent = ''; refresh() }))
$('mirrorAll').onchange = () => act(invoke('save_settings', { patch: { mirrorAll: $('mirrorAll').checked } })).then(refresh)
$('launchAtLogin').onchange = () => act(invoke('save_settings', { patch: { launchAtLogin: $('launchAtLogin').checked } }))
$('saverepo').onclick = () => act(invoke('save_settings', { patch: { repoPath: $('repoPath').value } }))
$('chooseroot').onclick = () => act(invoke('choose_root')).then(refresh)
$('openroot').onclick = () => act(invoke('open_folder', { path: null }))
$('clearroot').onclick = () => confirm('Stop mirroring to this folder? Files stay where they are.') && act(invoke('clear_root')).then(refresh)
$('msfEula').onclick = e => { e.preventDefault(); act(invoke('open_ms_fonts_eula')) }
$('msfAccept').onchange = () => ($('msfInstall').disabled = !$('msfAccept').checked)
$('msfInstall').onclick = () => act(invoke('install_ms_fonts', { accept: $('msfAccept').checked })).then(refresh)
$('msfKeep').onclick = () => act(invoke('install_ms_fonts', { accept: true })).then(refresh)
$('msfRemove').onclick = () => confirm('Remove the Microsoft core fonts? Documents using Arial/Times New Roman/Courier New will use Liberation.') && act(invoke('remove_ms_fonts')).then(refresh)
$('tlInstall').onclick = () => act(invoke('install_texlive')).then(refresh)
$('wzFolder').onchange = () => ($('wzFolderRow').hidden = !$('wzFolder').checked)
$('wzBrowse').onclick = () => act(invoke('choose_root')).then(p => { if (p) { $('wzPreset').innerHTML = `<option value="${esc(p)}">${esc(p)}</option>` + $('wzPreset').innerHTML } })
$('wzCloud').onchange = () => ($('wzCloudRow').hidden = !$('wzCloud').checked)
$('wzDone').onclick = () => invoke('finish_setup', { cloud: $('wzCloud').checked, cloudUrl: $('wzCloud').checked ? $('wzCloudUrl').value : null, folder: $('wzFolder').checked ? $('wzPreset').value : null })
  .then(() => { $('wizard').hidden = true; $('err').textContent = ''; filled = false; refresh() })
  .catch(e => { $('err').textContent = String(e) })
$('usePreset').onclick = () => $('preset').value && act(invoke('finish_setup', { cloud: state.config.sync.cloudSync, cloudUrl: null, folder: $('preset').value })).then(refresh)
$('checkUpdates').onclick = () => act(invoke('check_updates'))
refresh()
setInterval(refresh, 1500)
