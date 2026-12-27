const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const yaml = require('../reachability/node_modules/js-yaml');
const dirAction = path.resolve(__dirname, '../test-scope');
const GIT_ENV = {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'};
const git = (cwd, ...args) => {
 const r = spawnSync('git', ['-c','user.email=t@example.com','-c','user.name=t','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args], {cwd, encoding:'utf8', env: GIT_ENV});
 assert.equal(r.status, 0, r.stderr);
 return r.stdout.trim();
};
function fixture(t, change, moves = {}, seed = {}) {
 const base = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-'));
 t.after(() => fs.rmSync(base, {recursive:true, force:true}));
 const origin = path.join(base, 'origin'); fs.mkdirSync(origin);
 git(origin, 'init', '-q', '-b', 'main', '--template=');
 fs.writeFileSync(path.join(origin, 'a.py'), 'x = 1\n');
 for (const [n, body] of Object.entries(seed)) { fs.mkdirSync(path.dirname(path.join(origin, n)), {recursive:true}); fs.writeFileSync(path.join(origin, n), body); }
 git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'base');
 const baseSha = git(origin, 'rev-parse', 'HEAD');
 const work = path.join(base, 'work');
 git(base, 'clone', '-q', '--template=', origin, work);
 for (const [from, to] of Object.entries(moves)) { fs.mkdirSync(path.dirname(path.join(work, to)), {recursive:true}); git(work, 'mv', from, to); }
 for (const [name, body] of Object.entries(change)) {
  fs.mkdirSync(path.dirname(path.join(work, name)), {recursive:true});
  fs.writeFileSync(path.join(work, name), body);
 }
 git(work, 'add', '.'); git(work, 'commit', '-qm', 'change');
 return {work, baseSha, temp: fs.mkdtempSync(path.join(base, 'tmp-'))};
}
const bash = (script, env, cwd, temp) => {
 const out = path.join(temp, 'output'); fs.writeFileSync(out, '');
 const r = spawnSync('bash', [path.join(dirAction, script)], {cwd, encoding:'utf8',
  env: {PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', RUNNER_TEMP: temp, GITHUB_OUTPUT: out, TOKEN: 'x', ...env}});
 const outputs = Object.fromEntries(fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => l.split(/=(.*)/s).slice(0, 2)));
 return {...r, outputs};
};
const select = (kind, env, f) => {
 const r = bash('select.sh', {KIND: kind, ...env}, f.work, f.temp);
 assert.equal(r.status, 0, r.stdout + r.stderr);
 return r.outputs;
};

for (const kind of ['node', 'python']) {
 const src = kind === 'node' ? 'a.js' : 'a.py';
 test(`${kind}: pull_request narrows to the changed scope`, t => {
  const f = fixture(t, {[src]: 'y\n'});
  const out = select(kind, {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:f.baseSha}, f);
  assert.equal(out.effective, 'changed'); assert.equal(out.changed, '1');
  assert.match(fs.readFileSync(path.join(f.temp, 'changed-files.txt'), 'utf8'), new RegExp(src));
 });
 for (const event of ['merge_group', 'push', 'schedule', 'workflow_dispatch']) {
  test(`${kind}: ${event} always runs the full suite`, t => {
   const f = fixture(t, {[src]: 'y\n'});
   const out = select(kind, {SCOPE:'auto', EVENT:event, BASE_SHA:f.baseSha}, f);
   assert.equal(out.effective, 'full'); assert.equal(out.reason, `event-${event}`);
  });
 }
 test(`${kind}: a missing base, failed fetch or unknown value falls open to full`, t => {
  const f = fixture(t, {[src]: 'y\n'});
  for (const BASE_SHA of ['', '0'.repeat(40)])
   assert.equal(select(kind, {SCOPE:'auto', EVENT:'pull_request', BASE_SHA}, f).effective, 'full');
  assert.equal(select(kind, {SCOPE:'chnaged', EVENT:'pull_request', BASE_SHA:f.baseSha}, f).effective, 'full');
  assert.equal(select(kind, {SCOPE:'full', EVENT:'pull_request', BASE_SHA:f.baseSha}, f).effective, 'full');
 });
 test(`${kind}: dependency or workflow changes force the full suite`, t => {
  const shared = kind === 'node' ? 'package.json' : 'pyproject.toml';
  for (const file of [shared, '.github/workflows/ci.yml']) {
   const f = fixture(t, {[src]: 'y\n', [file]: '{}\n'});
   const out = select(kind, {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:f.baseSha}, f);
   assert.equal(out.effective, 'full', file); assert.equal(out.reason, 'shared-config-changed');
  }
 });
}
test('an empty diff falls open to full', t => {
 const f = fixture(t, {'a.py': 'y\n'});
 const head = git(f.work, 'rev-parse', 'HEAD');
 git(f.work, 'push', '-q', 'origin', 'HEAD:refs/heads/same');
 const out = select('python', {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:head}, f);
 assert.equal(out.effective, 'full'); assert.equal(out.reason, 'empty-diff');
});
const SHARED = {
 node: ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'bun.lock', 'bun.lockb', '.npmrc', '.yarnrc', '.yarnrc.yml', 'tsconfig.json', 'tsconfig.base.json', 'jest.config.js',
  'vitest.config.ts', 'vite.config.ts', '.nvmrc', 'ui/package.json', 'ui/yarn.lock'],
 python: ['requirements.txt', 'requirements-dev.txt', 'constraints.txt', 'pyproject.toml', 'setup.py', 'setup.cfg', 'tox.ini',
  'pytest.ini', 'conftest.py', 'tests/conftest.py', 'uv.lock', 'poetry.lock', 'Pipfile', 'Pipfile.lock', '.python-version',
  'svc/pyproject.toml', 'svc/poetry.lock'],
};
for (const [kind, files] of Object.entries(SHARED)) {
 for (const file of files) {
  test(`${kind}: a change to ${file} runs the full suite`, t => {
   const f = fixture(t, {[kind === 'node' ? 'a.js' : 'b.py']: 'y\n', [file]: 'x\n'});
   const out = select(kind, {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:f.baseSha}, f);
   assert.equal(out.effective, 'full', file); assert.equal(out.reason, 'shared-config-changed');
  });
 }
}
test('source files that only resemble lockfiles still narrow', t => {
 for (const [kind, file] of [['node', 'src/yarn.lock.ts'], ['node', 'lib/bun.lockfile.js'], ['python', 'pkg/poetry_lock.py'], ['python', 'pkg/requirements.py']]) {
  const f = fixture(t, {[file]: 'y\n'});
  assert.equal(select(kind, {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:f.baseSha}, f).effective, 'changed', file);
 }
});
test('a working-directory below the root gets names relative to it; outside changes fall open', t => {
 const sub = (f, env) => select('python', {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:f.baseSha, ...env}, {...f, work: path.join(f.work, 'pkg')});
 let f = fixture(t, {'pkg/a.py': 'y\n', 'pkg/x/test_b.py': 'y\n'});
 let out = sub(f);
 assert.equal(out.effective, 'changed'); assert.equal(out.changed, '2');
 assert.deepEqual(fs.readFileSync(path.join(f.temp, 'changed-files.txt'), 'utf8').trim().split('\n').sort(), ['a.py', 'x/test_b.py']);
 assert.deepEqual(fs.readFileSync(path.join(f.temp, 'changed-files.z'), 'utf8').split('\0').filter(Boolean).sort(), ['a.py', 'x/test_b.py']);
 f = fixture(t, {'pkg/a.py': 'y\n', 'other.py': 'y\n'});
 out = sub(f); assert.equal(out.effective, 'full'); assert.equal(out.reason, 'outside-working-directory');
 f = fixture(t, {'pkg/a.py': 'y\n', 'pkg-extra/b.py': 'y\n'});   // sibling sharing the prefix text is outside
 out = sub(f); assert.equal(out.effective, 'full'); assert.equal(out.reason, 'outside-working-directory');
 f = fixture(t, {'pkg/a.py': 'y\n', 'pkg/poetry.lock': 'x\n'});
 out = sub(f); assert.equal(out.effective, 'full'); assert.equal(out.reason, 'shared-config-changed');
});
// Destination names deliberately do not match the shared-config rule: only the OLD path can trigger it.
const RENAMED_AWAY = [['python', 'poetry.lock'], ['node', 'yarn.lock'], ['python', 'pyproject.toml'], ['node', 'package.json'], ['node', 'pnpm-lock.yaml']];
for (const [kind, file] of RENAMED_AWAY) {
 test(`rename: ${file} moved away falls open (${kind})`, t => {
  const f = fixture(t, {}, {[file]: `moved/${file}.old`}, {[file]: `# ${file}\nkeep=1\nmore=2\nlines=3\n`});
  assert.doesNotMatch(`moved/${file}.old`, /(^|\/)(poetry\.lock|yarn\.lock|pyproject\.toml|package\.json|pnpm-lock\.yaml)$/);
  const out = select(kind, {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:f.baseSha}, f);
  assert.equal(out.effective, 'full', file); assert.equal(out.reason, 'shared-config-changed', file);
 });
}
test('rename: a workflow moved out of .github falls open', t => {
 const f = fixture(t, {}, {'.github/workflows/ci.yml': 'ci.yml.old'}, {'.github/workflows/ci.yml': 'on: push\njobs: {}\n# padding for rename detection\n'});
 const out = select('python', {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:f.baseSha}, f);
 assert.equal(out.effective, 'full', 'workflow'); assert.equal(out.reason, 'shared-config-changed', 'workflow');
});
test('rename: a move from outside the working directory into it falls open', t => {
 const f = fixture(t, {}, {'other.py': 'pkg/other.py'}, {'other.py': 'import os\n# moved file with enough content to be a rename\nx = 1\ny = 2\n'});
 const out = select('python', {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:f.baseSha}, {...f, work: path.join(f.work, 'pkg')});
 assert.equal(out.effective, 'full', 'move into working directory'); assert.equal(out.reason, 'outside-working-directory');
});
test('an unknown kind runs the full suite', t => {
 const f = fixture(t, {'a.py': 'y\n'});
 assert.equal(select('ruby', {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:f.baseSha}, f).effective, 'full');
});

const runStep = (kind, effective, files, extra, setup) => t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-run-'));
 t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
 setup?.(dir);
 fs.writeFileSync(path.join(dir, 'changed-files.txt'), files.join('\n') + '\n');
 fs.writeFileSync(path.join(dir, 'changed-files.z'), files.map(f => f + '\0').join(''));
 return spawnSync('bash', [path.join(dirAction, 'run.sh')], {cwd:dir, encoding:'utf8',
  env:{PATH:process.env.PATH, RUNNER_TEMP:dir, KIND:kind, EFFECTIVE:effective, CHANGED_COMMAND:'',
   FULL_COMMAND:'echo FULL', EXEC_PREFIX:'echo EXEC', ...extra}});
};
const pySetup = d => {
 fs.writeFileSync(path.join(d, 'widget.py'), 'x=1\n');
 fs.writeFileSync(path.join(d, 'test_widget.py'), 'import widget\n');
 fs.writeFileSync(path.join(d, 'test_other.py'), 'pass\n');
};
test('python: changed scope runs only the matching tests, else the full command', t => {
 const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bin-'));
 t.after(() => fs.rmSync(bin, {recursive:true, force:true}));
 fs.writeFileSync(path.join(bin, 'python'), '#!/bin/sh\necho PYTHON "$@"\n', {mode:0o755});
 const env = {PATH: `${bin}:${process.env.PATH}`};
 let r = runStep('python', 'changed', ['widget.py'], env, pySetup)(t);
 assert.match(r.stdout, /PYTHON -m pytest -q .*test_widget\.py/); assert.doesNotMatch(r.stdout, /test_other|FULL/);
 for (const files of [['README.md'], ['orphan.py'], ['widget.py', 'README.md']]) {
  r = runStep('python', 'changed', files, env, pySetup)(t);
  assert.match(r.stdout, /full suite[\s\S]*FULL/, files.join());
 }
 r = runStep('python', 'full', ['widget.py'], env, pySetup)(t);
 assert.equal(r.stdout.trim(), 'FULL');
});
test('node: changed scope uses the declared runner, otherwise the full command', t => {
 const setup = d => fs.writeFileSync(path.join(d, 'package.json'), '{"devDependencies":{"vitest":"1"}}');
 let r = runStep('node', 'changed', ['src/a.ts', 'README.md'], {}, setup)(t);
 assert.match(r.stdout, /EXEC vitest related --run \.\/src\/a\.ts/); assert.doesNotMatch(r.stdout, /FULL/);
 r = runStep('node', 'changed', ['README.md'], {}, setup)(t);
 assert.match(r.stdout, /FULL/);
 r = runStep('node', 'changed', ['src/a.ts'], {}, d => fs.writeFileSync(path.join(d, 'package.json'), '{}'))(t);
 assert.match(r.stdout, /no safe changed selection[\s\S]*FULL/);
});
const argvStub = (dir, name) => {
 const f = path.join(dir, name);
 fs.writeFileSync(f, '#!/bin/sh\nfor a in "$@"; do printf "ARG<%s>\\n" "$a"; done\n', {mode:0o755});
 return f;
};
const ARGS = ['src/my file.ts', 'src/a*.ts', 'src/-flag.ts', 'src/[x].ts', "src/it's.ts"];
test('node: file names with spaces, globs and leading dashes reach the runner as single arguments', t => {
 const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bin-'));
 t.after(() => fs.rmSync(bin, {recursive:true, force:true}));
 const setup = d => {
  fs.writeFileSync(path.join(d, 'package.json'), '{"devDependencies":{"vitest":"1"}}');
  fs.mkdirSync(path.join(d, 'src'));
  for (const f of ['src/a1.ts', 'src/a2.ts', 'src/x.ts']) fs.writeFileSync(path.join(d, f), '');  // a glob would expand to these
 };
 const r = runStep('node', 'changed', ARGS, {EXEC_PREFIX: argvStub(bin, 'runner')}, setup)(t);
 assert.equal(r.status, 0, r.stderr);
 const got = r.stdout.trim().split('\n');
 assert.deepEqual(got, ['ARG<vitest>', 'ARG<related>', 'ARG<--run>', ...ARGS.map(a => `ARG<./${a}>`)]);
});
test('python: test file names with spaces and glob characters reach pytest as single arguments', t => {
 const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bin-'));
 t.after(() => fs.rmSync(bin, {recursive:true, force:true}));
 argvStub(bin, 'python');
 const names = ['tests/test_my file.py', 'tests/test_a*.py', 'tests/test_[1].py'];
 const setup = d => {
  fs.mkdirSync(path.join(d, 'tests'));
  for (const n of [...names, 'tests/test_a1.py', 'tests/test_a2.py']) fs.writeFileSync(path.join(d, n), '');
  fs.writeFileSync(path.join(d, 'my mod.py'), 'x=1\n');
  fs.writeFileSync(path.join(d, 'tests/test_uses.py'), 'import my mod\n');
 };
 let r = runStep('python', 'changed', names, {PATH: `${bin}:${process.env.PATH}`}, setup)(t);
 assert.equal(r.status, 0, r.stderr);
 assert.deepEqual(r.stdout.trim().split('\n'), ['ARG<-m>', 'ARG<pytest>', 'ARG<-q>', ...names.map(n => `ARG<./${n}>`)]);
 // a changed module whose name has a space finds the test that mentions it, once
 r = runStep('python', 'changed', ['my mod.py', 'tests/test_uses.py'], {PATH: `${bin}:${process.env.PATH}`}, setup)(t);
 assert.deepEqual(r.stdout.trim().split('\n').slice(3), ['ARG<./tests/test_uses.py>']);
});
test('select: a file name with a newline falls open, other odd names narrow', t => {
 const ok = fixture(t, {'a b.py': 'y\n', "c'd*.py": 'y\n', 'é.py': 'y\n'});
 let out = select('python', {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:ok.baseSha}, ok);
 assert.equal(out.effective, 'changed'); assert.equal(out.changed, '3');
 const bad = fixture(t, {'x\ny.py': 'y\n'});
 out = select('python', {SCOPE:'auto', EVENT:'pull_request', BASE_SHA:bad.baseSha}, bad);
 assert.equal(out.effective, 'full'); assert.equal(out.reason, 'unsafe-filename');
});
test('a failing changed run or failing full run keeps its exit code', t => {
 let r = runStep('node', 'changed', ['a.ts'], {CHANGED_COMMAND:'exit 7'})(t);
 assert.equal(r.status, 7);
 r = runStep('node', 'full', ['a.ts'], {FULL_COMMAND:'exit 3'})(t);
 assert.equal(r.status, 3);
});
test('the receipt is sanitized JSON with the effective scope', t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-rcpt-'));
 t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
 const r = bash('receipt.sh', {REPO:'o/r', SHA:'a'.repeat(40), EVENT:'pull_request', SCOPE:'auto"x', EFFECTIVE:'changed', REASON:'', CHANGED:'3', OUTCOME:'success', KEY:'node-./ui web'}, dir, dir);
 assert.equal(r.status, 0, r.stderr);
 const doc = JSON.parse(fs.readFileSync(path.join(dir, 'test-scope-receipt.json'), 'utf8'));
 assert.equal(doc.schema, 'test-scope-receipt/v1'); assert.equal(doc.effective, 'changed');
 assert.equal(doc.requested, 'auto_x'); assert.equal(doc.changed_files, 3);
 assert.equal(r.outputs.key, 'node-._ui_web');
});
test('action: composite, pinned, receipt and upload always run and cannot fail the gate', () => {
 const a = yaml.load(fs.readFileSync(path.join(dirAction, 'action.yml'), 'utf8'));
 assert.equal(a.runs.using, 'composite');
 assert.equal(a.inputs.scope.default, 'auto');
 const steps = a.runs.steps;
 assert.equal(steps.find(s => s.id === 'receipt').if, '${{ always() }}');
 const up = steps.find(s => s.uses);
 assert.match(up.uses, /^actions\/upload-artifact@[a-f0-9]{40}/);
 assert.equal(up['continue-on-error'], true); assert.equal(up.if, '${{ always() }}');
 for (const s of steps.filter(s => s.run)) assert.equal(s.shell, 'bash');
});
