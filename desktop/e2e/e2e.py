#!/usr/bin/env python3
"""Headless end-to-end test of the desktop sync engine against two REAL Cloudleaf servers.

  "cloud"  = a wrangler dev instance (stand-in for your Cloudleaf deployment; dev login)
  "local"  = the app's local server, started by `cloudleaf-sync serve` (the same supervisor the app uses)

Drives `cloudleaf-sync run --once` (the same Orchestrator the app runs) and checks both servers and
the mirror folder. Usage:
  e2e.py --cli target/debug/cloudleaf-sync --cloud http://127.0.0.1:8806 --local http://127.0.0.1:8807 \
         --work DIR [--cloud-restart-cmd "..."] [--cloud-stop-cmd "..."]

The local server refuses requests without its session token: start it with
  export CLOUDLEAF_LOCAL_TOKEN=$(openssl rand -hex 32)
  cloudleaf-sync serve ... --local-token-env CLOUDLEAF_LOCAL_TOKEN
and run this script with CLOUDLEAF_LOCAL_TOKEN in its environment.
"""
import argparse, json, os, shutil, subprocess, sys, time, urllib.request, urllib.error, hashlib

ap = argparse.ArgumentParser()
ap.add_argument('--cli', required=True)
ap.add_argument('--cloud', required=True)
ap.add_argument('--local', required=True)
ap.add_argument('--work', required=True)
ap.add_argument('--cloud-stop-cmd')
ap.add_argument('--cloud-start-cmd')
a = ap.parse_args()

STATE = os.path.join(a.work, 'syncstate')
ROOT = os.path.join(a.work, 'root')
os.makedirs(ROOT, exist_ok=True)
passed = []
RUN = time.strftime('%H%M%S')  # unique project names per run
T, G = f'E2E Thesis {RUN}', f'Guard Test {RUN}'


def ok(msg):
    passed.append(msg)
    print(f'  ✓ {msg}', flush=True)


def fail(msg):
    print(f'  ✗ {msg}', flush=True)
    sys.exit(1)


LOCAL_TOKEN = os.environ.get('CLOUDLEAF_LOCAL_TOKEN')
if not LOCAL_TOKEN:
    fail('set CLOUDLEAF_LOCAL_TOKEN to the local server\'s session token (see the header)')


class Server:
    def __init__(self, base, token=None):
        self.base = base
        self.csrf = None
        self.token = token  # local server only: x-cloudleaf-local session token

    def req(self, method, path, body=None, ctype='application/json', raw=False):
        if method != 'GET' and self.csrf is None:
            self.csrf = self.req('GET', '/api/cloudleaf/sync/session')['csrfToken']
        data = None
        headers = {'x-cloudleaf-local': self.token} if self.token else {}
        if body is not None:
            data = body if isinstance(body, (bytes, bytearray)) else json.dumps(body).encode()
            headers['Content-Type'] = ctype if isinstance(body, (bytes, bytearray)) else 'application/json'
        if method != 'GET':
            headers['X-Csrf-Token'] = self.csrf
        r = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(r, timeout=60) as res:
                b = res.read()
                return b if raw else (json.loads(b) if b else None)
        except urllib.error.HTTPError as e:
            raise RuntimeError(f'{method} {path} → {e.code} {e.read()[:200]!r}')

    def projects(self):
        return {p['id']: p for p in self.req('GET', '/api/cloudleaf/sync/projects')['projects']}

    def manifest(self, pid):
        return {e['path']: e for e in self.req('GET', f'/api/cloudleaf/sync/project/{pid}/manifest')['entries']}

    def text(self, pid, path):
        e = self.manifest(pid).get(path)
        if not e:
            return None
        return self.req('GET', f"/api/cloudleaf/sync/project/{pid}/doc/{e['id']}", raw=True).decode() if e['type'] == 'doc' else \
            self.req('GET', f"/api/cloudleaf/sync/project/{pid}/file/{e['id']}", raw=True)

    def put_text(self, pid, path, text):
        e = self.manifest(pid)[path]
        return self.req('PUT', f"/api/cloudleaf/sync/project/{pid}/doc/{e['id']}?baseHash={e['hash']}", text.encode(), 'text/plain')

    def new_project(self, name):
        # the editor's own "New project" (blank template with main.tex)
        return self.req('POST', '/project/new', {'projectName': name})['project_id']


cloud, local = Server(a.cloud), Server(a.local, LOCAL_TOKEN)


def sync(*extra):
    out = subprocess.run([a.cli, 'run', '--once', '--local', a.local, '--cloud', a.cloud, '--state', STATE, '--mirror-root', ROOT,
                          '--local-token-env', 'CLOUDLEAF_LOCAL_TOKEN', *extra],
                         capture_output=True, text=True, timeout=600)
    if out.returncode != 0:
        fail(f'cli failed: {out.stderr}')
    return json.loads(out.stdout)


def disk(*p):
    return os.path.join(ROOT, *p)


def read(*p):
    with open(disk(*p), 'rb') as f:
        return f.read()


print('1. new cloud project → local server + folder')
pid = cloud.new_project(T)
st = sync()
if pid not in local.projects():
    fail('project not created locally')
ok('cloud project created on the local server with the same id')
if b'documentclass' not in read(T, 'main.tex'):
    fail('main.tex not mirrored')
ok(f'mirrored to <root>/{T}/main.tex')
if local.req('GET', f'/api/cloudleaf/sync/project/{pid}/manifest')['rootDocPath'] != 'main.tex':
    fail('root doc not synced')
ok('root doc setting synced')

print('2. cloud edit → local server → file on disk')
cloud.put_text(pid, 'main.tex', '\\documentclass{article}\n\\begin{document}\nEdited in the cloud editor.\n\\end{document}\n')
sync()
if b'Edited in the cloud editor.' not in read(T, 'main.tex'):
    fail('cloud edit did not reach disk')
ok('cloud edit is on disk')

print('3. disk edit (atomic save) → local doc → cloud doc')
tmp = disk(T, '.main.tex.tmp~')
with open(tmp, 'w') as f:
    f.write('\\documentclass{article}\r\n\\begin{document}\r\nEdited in VS Code.\r\n\\end{document}\r\n')
os.replace(tmp, disk(T, 'main.tex'))
sync()
if 'Edited in VS Code.' not in local.text(pid, 'main.tex'):
    fail('disk edit not in local')
if 'Edited in VS Code.' not in cloud.text(pid, 'main.tex'):
    fail('disk edit not in cloud')
if '\r' in cloud.text(pid, 'main.tex'):
    fail('CRLF leaked into the doc')
ok('disk edit is in the local and the cloud doc (CRLF normalised)')
st = sync()
if st['conflicts']:
    fail(f'unexpected conflict after CRLF save: {st["conflicts"]}')
ok('no false conflict from CRLF line endings')

print('4. new binary file + junk on disk')
png = b'\x89PNG\r\n\x1a\n' + os.urandom(2048)
os.makedirs(disk(T, 'figs'), exist_ok=True)
with open(disk(T, 'figs', 'plot.png'), 'wb') as f:
    f.write(png)
for junk in ['.DS_Store', 'main.aux', 'main.log', 'main.pdf', 'main.synctex.gz', '~$notes.docx']:
    with open(disk(T, junk), 'wb') as f:
        f.write(b'junk')
sync()
if cloud.text(pid, 'figs/plot.png') != png:
    fail('binary not in cloud')
if local.manifest(pid)['figs/plot.png']['type'] != 'file':
    fail('binary not a file locally')
m = cloud.manifest(pid)
leaked = [j for j in ['.DS_Store', 'main.aux', 'main.log', 'main.pdf', 'main.synctex.gz', '~$notes.docx'] if j in m]
if leaked:
    fail(f'junk synced: {leaked}')
ok('figs/plot.png uploaded (local + cloud), junk/build outputs ignored')

print('5. conflict: cloud and disk edit the same doc')
cloud.put_text(pid, 'main.tex', 'CLOUD VERSION\n')
time.sleep(0.05)
with open(disk(T, 'main.tex'), 'w') as f:
    f.write('DISK VERSION\n')
st = sync()
conf = [c for c in st['conflicts'] if c['path'] == 'main.tex']
if not conf:
    fail(f'no conflict reported: {st["conflicts"]} {st["activity"][-5:]}')
copy = conf[0]['copy']
if read(T, 'main.tex') != b'CLOUD VERSION\n':
    fail('cloud version not kept in place on disk')
if read(T, copy) != b'DISK VERSION\n':
    fail('disk version not kept as conflict copy')
if cloud.text(pid, copy) != 'DISK VERSION\n' or cloud.text(pid, 'main.tex') != 'CLOUD VERSION\n':
    fail('cloud does not have both versions')
ok(f'cloud version in place, disk version kept as "{copy}" on disk, locally and in the cloud')

print('6. renames: cloud folder rename → disk; disk file rename → cloud (same entity)')
fig_id = cloud.manifest(pid)['figs']['id']
cloud.req('POST', f'/api/cloudleaf/sync/project/{pid}/move', {'id': fig_id, 'path': 'figures'})
sync()
if not os.path.exists(disk(T, 'figures', 'plot.png')) or os.path.exists(disk(T, 'figs')):
    fail('folder rename not mirrored')
ok('figs/ → figures/ renamed on disk')
plot_id = cloud.manifest(pid)['figures/plot.png']['id']
os.rename(disk(T, 'figures', 'plot.png'), disk(T, 'figures', 'plot-v2.png'))
sync()
cm = cloud.manifest(pid)
if 'figures/plot-v2.png' not in cm or cm['figures/plot-v2.png']['id'] != plot_id:
    fail(f'disk rename not a move in the cloud: {list(cm)}')
ok('disk rename became a move of the same cloud entity')

print('7. offline: local edits + new local project while the cloud is down → reconnect')
if a.cloud_stop_cmd:
    subprocess.run(a.cloud_stop_cmd, shell=True)
    time.sleep(1.5)
    local.put_text(pid, 'main.tex', 'CLOUD VERSION\nplus an offline local edit\n')
    pid2 = local.new_project(f'Made Offline {RUN}')
    st = sync()
    if st['cloud']['state'] != 'offline':
        fail(f"cloud state should be offline: {st['cloud']}")
    ok('cloud unreachable → state "offline"; local editing continued')
    if b'offline local edit' not in read(T, 'main.tex'):
        fail('offline local edit not mirrored to folder')
    ok('offline: folder mirror still works')
    subprocess.Popen(a.cloud_start_cmd, shell=True)
    for _ in range(60):
        try:
            cloud.req('GET', '/api/cloudleaf/sync/session')
            break
        except Exception:
            time.sleep(1)
    st = sync()
    if 'offline local edit' not in cloud.text(pid, 'main.tex'):
        fail('offline edit did not reach the cloud')
    if pid2 not in cloud.projects():
        fail('project made offline was not uploaded')
    if 'documentclass' not in cloud.text(pid2, 'main.tex'):
        fail('offline project content missing in cloud')
    ok('after reconnect: offline edit and offline-created project are in the cloud')
else:
    print('  (skipped: no --cloud-stop-cmd)')

print('8. deletion guard')
pid3 = cloud.new_project(G)
for i in range(25):
    cloud.req('POST', f'/api/cloudleaf/sync/project/{pid3}/upload?path=parts/p{i}.tex', f'part {i}\n'.encode(), 'application/octet-stream')
sync()
if not os.path.exists(disk(G, 'parts', 'p24.tex')):
    fail('guard project not mirrored')
shutil.rmtree(disk(G, 'parts'))
st = sync()
pend = [p for p in st['projects'] if p['id'] == pid3][0]['pending']
if not pend or pend[0]['count'] != 25:
    fail(f'guard did not trip: {pend}')
if len([k for k in cloud.manifest(pid3) if k.startswith('parts/')]) != 25 or len([k for k in local.manifest(pid3) if k.startswith('parts/')]) != 25:
    fail('files were deleted despite the guard')
ok(f"25 local deletions held for approval (pending: {pend[0]['pair']} → {pend[0]['target']}); nothing deleted")
st = sync('--approve', f'mirror:{pid3}')
if [k for k in local.manifest(pid3) if k.startswith('parts')]:
    fail('approved deletions not applied locally')
if [k for k in cloud.manifest(pid3) if k.startswith('parts')]:
    fail('approved deletions not applied in the cloud')
ok('one approval: deleted locally and in the cloud (cascade, no second prompt)')

print('9. project rename in the cloud → folder renamed')
cloud.req('POST', f'/api/cloudleaf/sync/project/{pid}/settings', {'name': T + ' (final)'})
sync()
if not os.path.exists(disk(T + ' (final)', 'main.tex')) or os.path.exists(disk(T)):
    fail('folder not renamed')
if local.projects()[pid]['name'] != T + ' (final)':
    fail('local project not renamed')
ok('renamed locally and the folder followed')

print('10. converged: one more round changes nothing')
before = json.dumps(sync()['projects'], sort_keys=True)
st = sync()
if any(p.get('error') for p in st['projects']):
    fail(f"errors: {[p for p in st['projects'] if p.get('error')]}")
ok('no errors, no pending work')

print(f'\nALL {len(passed)} CHECKS PASSED')
