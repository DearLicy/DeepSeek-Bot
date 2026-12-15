"""Construct a reviewed OSS tree from a pinned checkout, without running its code."""
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys

pin = json.loads(Path('upstream.lock.json').read_text())['sources'][0]
excluded = json.loads(Path('migration/excluded.json').read_text())
source = Path(sys.argv[1]).resolve()
output = Path(sys.argv[2]).resolve()
output.mkdir(parents=True, exist_ok=True)
env = {**os.environ, 'GIT_INDEX_FILE': str(output / 'oss.index')}


def git(*args, data=None):
    return subprocess.check_output(['git', *args], input=data, env=env)


def require(ok, msg):
    if not ok:
        raise SystemExit(msg)


def entries(tree):
    return {p: row for row in tree.rstrip(b'\0').split(b'\0')
            for _, p in [row.split(b'\t', 1)]}


def install(rows):
    git('update-index', '-z', '--index-info', data=b'\0'.join(rows) + b'\0')


require(git('-C', source, 'rev-parse', 'HEAD').decode().strip() == pin['commit'], 'wrong checkout')
git('fetch', '--no-tags', '--depth=1', str(source), pin['commit'])
require(git('rev-parse', 'FETCH_HEAD^{tree}').decode().strip() == pin['tree'], 'wrong root')
full = git('ls-tree', '-rz', 'FETCH_HEAD')
require(sha256(full).hexdigest() == pin['lsTreeSha256'], 'file manifest mismatch')
files = entries(full)
require(len(files) == pin['files'], 'wrong file count')
for item in excluded:
    path = item['path'].encode()
    expected = f"{item['mode']} blob {item['sha']}\t".encode() + path
    require(files.pop(path, None) == expected, 'invalid exclusion ' + item['path'])
require(not any(p.startswith((b'enterprise/', b'.github/', b'.tmp/')) for p in files), 'reserved path')
git('read-tree', '--empty')
install(files.values())
tree = git('write-tree').decode().strip()
require(tree == pin['ossTree'], 'filtered tree mismatch')
(output / 'files.txt').write_bytes(git('ls-tree', '-r', tree))
git('archive', '--format=tar', '-o', str(output / 'openmausbot-oss.tar'), tree)

# Carry only project metadata across the boundary. The original README and NOTICE
# belong to the upstream tree and must be present at this commit.
project = {p: row for p, row in entries(git('ls-tree', '-rz', 'HEAD')).items()
           if p.startswith((b'migration/', b'.github/workflows/'))
           or p in (b'docs/ACCEPTANCE.md', b'docs/PROJECT_PLAN.md', b'upstream.lock.json')}
require(not files.keys() & project.keys(), 'unexpected project file conflict')
install(project.values())
ignore = git('show', tree + ':.gitignore') + b'\n/.tmp/\n.env\n.env.*\n!.env.example\n*.log\n'
blob = git('hash-object', '-w', '--stdin', data=ignore).strip()
install([b'100644 blob ' + blob + b'\t.gitignore'])
result = git('write-tree').decode().strip()
diff = git('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', tree, result)
require(set(diff.rstrip(b'\0').split(b'\0')) == set(project) | {b'.gitignore'}, 'unreviewed differences')
report = {'upstream': pin, 'excluded': len(excluded), 'retained': len(files),
          'overlay': sorted(p.decode() for p in project) + ['.gitignore'], 'projectTree': result}
(output / 'report.json').write_text(json.dumps(report, indent=2) + '\n')
print(json.dumps(report, indent=2))
commit = git('commit-tree', result, '-p', 'HEAD', '-m',
             f"Import OpenMausBot OSS {pin['ref']} ({pin['commit']})",
             '-m', f"Upstream-tree: {pin['tree']}\nOSS-tree: {tree}").decode().strip()
(output / 'commit.txt').write_text(commit + '\n')
