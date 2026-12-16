const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const yaml = require('../reachability/node_modules/js-yaml');
const root = path.resolve(__dirname, '..');
const load = gate => yaml.load(fs.readFileSync(path.join(root, `.github/workflows/${gate}-gates.yml`), 'utf8'));
const git = (cwd, ...args) => {
 const r = spawnSync('git', ['-c','user.email=t@example.com','-c','user.name=t','-c','commit.gpgsign=false',...args], {cwd, encoding:'utf8'});
 assert.equal(r.status, 0, r.stderr);
 return r.stdout.trim();
};

// Build an origin with a base commit, then a clone whose HEAD adds `change`.
function fixture(t, change) {
 const base = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-'));
 t.after(() => fs.rmSync(base, {recursive:true, force:true}));
 const origin = path.join(base, 'origin'); fs.mkdirSync(origin);
 git(origin, 'init', '-q', '-b', 'main', '--template=');
 fs.writeFileSync(path.join(origin, 'a.py'), 'x = 1\n');
 git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'base');
 const baseSha = git(origin, 'rev-parse', 'HEAD');
 const work = path.join(base, 'work');
 git(base, 'clone', '-q', '--template=', origin, work);
 for (const [name, body] of Object.entries(change)) {
  fs.mkdirSync(path.dirname(path.join(work, name)), {recursive:true});
  fs.writeFileSync(path.join(work, name), body);
 }
 git(work, 'add', '.'); git(work, 'commit', '-qm', 'change');
 return {work, baseSha, temp: fs.mkdtempSync(path.join(base, 'tmp-'))};
}

function select(gate, env, cwd, temp) {
 const step = load(gate).jobs.gates.steps.find(s => s.id === 'scope');
 const out = path.join(temp, 'output');
 fs.writeFileSync(out, '');
 const r = spawnSync('bash', ['-e', '-c', step.run], {cwd, encoding:'utf8',
  env: {PATH: process.env.PATH, HOME: process.env.HOME, RUNNER_TEMP: temp, GITHUB_OUTPUT: out, TOKEN: 'x', ...env}});
 assert.equal(r.status, 0, r.stdout + r.stderr);
 return Object.fromEntries(fs.readFileSync(out, 'utf8').trim().split('\n').map(l => l.split(/=(.*)/s).slice(0, 2)));
}

for (const gate of ['node', 'python']) {
 const src = gate === 'node' ? 'a.js' : 'a.py';
 test(`${gate}: pull_request narrows to the changed scope`, t => {
  const f = fixture(t, {[src]: 'y\n'});
  const out = select(gate, {REQUESTED:'auto', EVENT:'pull_request', BASE_SHA:f.baseSha}, f.work, f.temp);
  assert.equal(out.effective, 'changed'); assert.equal(out.changed, '1');
  assert.match(fs.readFileSync(path.join(f.temp, 'changed-files.txt'), 'utf8'), new RegExp(src));
 });
 for (const event of ['merge_group', 'push', 'schedule', 'workflow_dispatch']) {
  test(`${gate}: ${event} always runs the full suite`, t => {
   const f = fixture(t, {[src]: 'y\n'});
   const out = select(gate, {REQUESTED:'auto', EVENT:event, BASE_SHA:f.baseSha}, f.work, f.temp);
   assert.equal(out.effective, 'full'); assert.equal(out.reason, `event-${event}`);
  });
 }
 test(`${gate}: a missing base, failed fetch or unknown value falls open to full`, t => {
  const f = fixture(t, {[src]: 'y\n'});
  assert.deepEqual(
   [{BASE_SHA:''}, {BASE_SHA:'0'.repeat(40)}].map(e => select(gate, {REQUESTED:'auto', EVENT:'pull_request', ...e}, f.work, f.temp).effective),
   ['full', 'full']);
  assert.equal(select(gate, {REQUESTED:'chnaged', EVENT:'pull_request', BASE_SHA:f.baseSha}, f.work, f.temp).effective, 'full');
  assert.equal(select(gate, {REQUESTED:'full', EVENT:'pull_request', BASE_SHA:f.baseSha}, f.work, f.temp).effective, 'full');
 });
 test(`${gate}: dependency or workflow changes force the full suite`, t => {
  const shared = gate === 'node' ? 'package.json' : 'pyproject.toml';
  for (const file of [shared, '.github/workflows/ci.yml']) {
   const f = fixture(t, {[src]: 'y\n', [file]: '{}\n'});
   const out = select(gate, {REQUESTED:'auto', EVENT:'pull_request', BASE_SHA:f.baseSha}, f.work, f.temp);
   assert.equal(out.effective, 'full', file); assert.equal(out.reason, 'shared-config-changed');
  }
 });
 test(`${gate}: declares test-scope default auto and writes an uploaded receipt`, () => {
  const wf = load(gate);
  assert.equal(wf.on.workflow_call.inputs['test-scope'].default, 'auto');
  const steps = wf.jobs.gates.steps;
  const receipt = steps.find(s => s.name === 'Write test-scope receipt');
  assert.equal(receipt.if, '${{ always() }}');
  assert.match(receipt.run, /test-scope-receipt\/v1/);
  const upload = steps.find(s => s.name === 'Upload test-scope receipt');
  assert.match(upload.uses, /^actions\/upload-artifact@[a-f0-9]{40}/);
  assert.equal(upload['continue-on-error'], true);
 });
}

test('python: changed scope runs only the matching tests, full suite otherwise', t => {
 const step = load('python').jobs.gates.steps.find(s => s.id === 'tests');
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-py-'));
 t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
 const call = (effective, files) => {
  fs.writeFileSync(path.join(dir, 'changed-files.txt'), files.join('\n') + '\n');
  return spawnSync('bash', ['-e', '-c', step.run.replaceAll('python -m pytest', 'echo PYTEST')], {cwd:dir, encoding:'utf8',
   env:{PATH:process.env.PATH, RUNNER_TEMP:dir, EFFECTIVE:effective, CHANGED_COMMAND:''}});
 };
 fs.writeFileSync(path.join(dir, 'widget.py'), 'x=1\n');
 fs.writeFileSync(path.join(dir, 'test_widget.py'), 'import widget\n');
 fs.writeFileSync(path.join(dir, 'test_other.py'), 'pass\n');
 assert.match(call('changed', ['widget.py']).stdout, /PYTEST -q \.\/test_widget\.py|PYTEST -q test_widget\.py/);
 assert.doesNotMatch(call('changed', ['widget.py']).stdout, /test_other/);
 assert.match(call('changed', ['README.md']).stdout, /full suite/);       // non-python change falls open
 assert.match(call('changed', ['orphan.py']).stdout, /full suite/);        // no matching test falls open
 assert.doesNotMatch(call('full', ['widget.py']).stdout, /test_widget/);   // full ignores the file list
});
