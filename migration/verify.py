"""Recheck the immutable baseline even after the original artifact expires."""
from hashlib import sha256
import json
from pathlib import Path
import subprocess

BASE = '1826b45f8b677e16e48347989fbcc805e6cbddf8'
ROOT = '10eb91614805b27a5f0f97cd76becfd5606fa89d'
PIN = json.loads(Path('upstream.lock.json').read_text())['sources'][0]


def git(*args):
    return subprocess.check_output(['git', *args])


git('merge-base', '--is-ancestor', BASE, 'HEAD')
assert git('rev-parse', BASE + '^{tree}').decode().strip() == ROOT
files = {r.split(b'\t', 1)[1]: r for r in git('ls-tree', '-rz', BASE).rstrip(b'\0').split(b'\0')}
overlay = {b'docs/PROJECT_PLAN.md', b'docs/ACCEPTANCE.md', b'upstream.lock.json',
           b'migration/first.mjs', b'migration/excluded.json', b'migration/import_oss.py',
           b'.github/workflows/import-oss.yml'}
for name in overlay:
    del files[name]
suffix = b'\n/.tmp/\n.env\n.env.*\n!.env.example\n*.log\n'
ignore = git('show', BASE + ':.gitignore')
assert ignore.endswith(suffix)
blob = subprocess.check_output(['git', 'hash-object', '--stdin'], input=ignore[:-len(suffix)]).strip()
files[b'.gitignore'] = b'100644 blob ' + blob + b'\t.gitignore'
assert len(files) == 11730
for entry in json.loads(Path('migration/excluded.json').read_text()):
    name = entry['path'].encode()
    assert name not in files
    files[name] = f"{entry['mode']} blob {entry['sha']}\t".encode() + name
manifest = b''.join(files[name] + b'\0' for name in sorted(files))
assert len(files) == PIN['files'] and sha256(manifest).hexdigest() == PIN['lsTreeSha256']
assert not git('ls-files', 'enterprise', 'apps/pages', 'apps/desktop', '.tmp')
for name in ['LICENSE', 'LICENSING.md', 'third_party', 'public/novnc-NOTICE.txt']:
    assert git('rev-parse', BASE + ':' + name) == git('rev-parse', 'HEAD:' + name), name
assert git('show', BASE + ':NOTICE') in Path('NOTICE').read_bytes()
assert json.loads(Path('package.json').read_text())['main'] == 'electron/boot.mjs'
for path in ['src/main.tsx', 'src/state', 'server/index.ts', 'electron/boot.mjs', 'pnpm-lock.yaml']:
    assert Path(path).exists(), path
print(f"{PIN['ref']}: {len(files)} tracked Git objects, 42 reviewed exclusions, {len(overlay)} overlays and .gitignore")
