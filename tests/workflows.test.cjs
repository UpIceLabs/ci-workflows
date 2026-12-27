const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const yaml = require('../reachability/node_modules/js-yaml');
const root = path.resolve(__dirname, '..');
const read = file => yaml.load(fs.readFileSync(path.join(root, file), 'utf8'));
const reaperFiles = ['stuck-run-reaper.yml', 'stuck-run-reaper-cancel.yml'];
const reusable = ['rust-gates.yml', 'node-gates.yml', 'python-gates.yml', 'secret-scan.yml', 'pr-card.yml'];
test('public workflows use hosted runners, read-only permissions and pinned Actions', () => {
 for (const file of fs.readdirSync(path.join(root, '.github/workflows'))) {
  const workflow = read(`.github/workflows/${file}`);
  assert.equal(workflow.on?.pull_request_target, undefined);
  assert.equal(workflow.on?.workflow_run, undefined);
  assert.deepEqual(workflow.permissions, reaperFiles.includes(file) ? {contents:'read',actions:'read'} : {contents:'read'});
  for (const job of Object.values(workflow.jobs)) {
   if (job.uses) assert.match(job.uses, /^\.\//);
   else if (reaperFiles.includes(file)) {
    assert.match(job['runs-on'], /inputs\.runs-on/);
    assert.doesNotMatch(job['runs-on'], /ubuntu-latest|CI_RUNNER/);
    assert.equal(workflow.on.workflow_call.inputs['runs-on'].required, true);
    assert.equal(workflow.on.workflow_call.inputs['runs-on'].default, undefined);
   }
   else if (reusable.includes(file)) {
    assert.match(job['runs-on'], /inputs\['runs-on'\] \|\| vars\.CI_RUNNER \|\| 'ubuntu-latest'/);
    assert.equal(workflow.on.workflow_call.inputs['runs-on'].type, 'string');
    assert.equal(workflow.on.workflow_call.inputs['runs-on'].default, '');
   }
   else assert.equal(job['runs-on'], 'ubuntu-latest');
   for (const step of job.steps || []) {
    if (step.uses && !step.uses.startsWith('./')) assert.match(step.uses, /@[a-f0-9]{40}$/);
    if (step.uses?.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
   }
  }
 }
});
test('composite Action pins dependencies and disables npm lifecycle scripts', () => {
 const action=read('reachability/action.yml');
 for (const step of action.runs.steps) {
  if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
  if (step.run?.includes('npm ci')) assert.match(step.run, /--ignore-scripts/);
 }
});
test('Python fails on zero tests and failing tests, passes real success', t => {
 const step = read('.github/workflows/python-gates.yml').jobs.gates.steps.find(s => s.name === 'Test (pytest)');
 // Hosted CI installs dependencies; execute the actual workflow test command here.
 const command = step.with['full-command'];  // the full-suite path the test-scope action runs
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-python-proof-'));
 t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
 const run = () => spawnSync('bash', ['-e','-o','pipefail','-c',command], {cwd:dir,encoding:'utf8',env:{...process.env,PYTEST_DISABLE_PLUGIN_AUTOLOAD:'1'}});
 let result = run(); assert.equal(result.status, 5, result.stdout + result.stderr);
 fs.writeFileSync(path.join(dir, 'test_example.py'), 'def test_example(): assert False\n');
 result=run(); assert.equal(result.status,1,result.stdout+result.stderr);
 fs.writeFileSync(path.join(dir, 'test_example.py'), 'def test_example(): assert True\n');
 result=run(); assert.equal(result.status,0,result.stdout+result.stderr);
});
test('the library declares an unconditional secret scan route', () => {
 const {audit} = require('../reachability/check-reachability.cjs');
 const manifest=JSON.parse(fs.readFileSync(path.join(root,'.github/ci-checks.json'),'utf8'));
 assert.equal(audit(root,manifest)[0].unconditional_pr,true);
});
test('hosted-by-default reusable workflows share one runs-on expression', () => {
 const expressions = reusable.map(file => Object.values(read(`.github/workflows/${file}`).jobs)[0]['runs-on']);
 assert.equal(new Set(expressions).size, 1);
});
test('every job has timeout-minutes; reusable gates take it as an input', () => {
 for (const file of fs.readdirSync(path.join(root, '.github/workflows'))) {
  const workflow = read(`.github/workflows/${file}`);
  for (const [name, job] of Object.entries(workflow.jobs)) {
   if (job.uses) continue; // timeout lives in the called workflow
   assert.ok(job['timeout-minutes'] !== undefined, `${file}:${name} lacks timeout-minutes`);
   if (file !== 'ci.yml') {
    assert.equal(job['timeout-minutes'], '${{ inputs.timeout-minutes }}');
    assert.equal(workflow.on.workflow_call.inputs['timeout-minutes'].type, 'number');
    assert.ok(workflow.on.workflow_call.inputs['timeout-minutes'].default > 0);
   }
  }
 }
});
test('stuck-run-reaper split: report is read-only everywhere, cancel is the only actions: write file', () => {
 const dir = path.join(root, '.github/workflows');
 const writers = fs.readdirSync(dir).filter(f => /actions:\s*write/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
 assert.deepEqual(writers, ['stuck-run-reaper-cancel.yml']);
 const report = read('.github/workflows/stuck-run-reaper.yml');
 const cancel = read('.github/workflows/stuck-run-reaper-cancel.yml');
 assert.doesNotMatch(fs.readFileSync(path.join(dir, 'stuck-run-reaper.yml'), 'utf8'), /:\s*write\b/);
 for (const w of [report, cancel]) {
  assert.ok(w.on.workflow_call, 'must be workflow_call');
  assert.equal(w.permissions.actions, 'read');
  const inp = w.on.workflow_call.inputs;
  assert.equal(inp.cancel, undefined);
  assert.equal(inp['in-progress-max-minutes'].default, 180);
  assert.equal(inp['queued-max-minutes'].default, 120);
  assert.equal(inp['runs-on'].required, true);
  assert.equal(inp['runs-on'].default, undefined);
  assert.equal(inp['exclude-workflows'].type, 'string');
  assert.equal(inp['exclude-workflows'].default, '');
 }
 assert.deepEqual(Object.keys(report.jobs), ['report']);
 assert.deepEqual(Object.keys(cancel.jobs), ['cancel']);
 assert.equal(report.jobs.report.permissions.actions, 'read');
 assert.equal(cancel.jobs.cancel.permissions.actions, 'write');
 const rs = report.jobs.report.steps[0], cs = cancel.jobs.cancel.steps[0];
 assert.equal(rs.env.CANCEL, 'false');
 assert.equal(cs.env.CANCEL, 'true');
 // Same filter/thresholds/exclusion logic in both: scripts identical.
 assert.equal(rs.run, cs.run);
 assert.match(rs.run, /command -v gh/);
 assert.match(rs.run, /databaseId != \$\{SELF_RUN_ID\}/);
 assert.match(rs.run, /--limit 500/);
 assert.match(rs.run, /EXCLUDE_JSON/);
});
test('templates: reaper caller reports by default; ci-caller passes runs-on explicitly', () => {
 const caller = fs.readFileSync(path.join(root, 'templates/stuck-run-reaper-caller.yml'), 'utf8');
 const live = yaml.load(caller);
 assert.match(live.jobs.reap.uses, /stuck-run-reaper\.yml@/);
 assert.equal(live.jobs.reap.permissions.actions, 'read');
 assert.match(caller, /#\s+uses: .*stuck-run-reaper-cancel\.yml@/);
 const ci = read('templates/ci-caller.yml');
 for (const job of Object.values(ci.jobs)) if (job.uses) assert.match(job.with['runs-on'], /^<ALLOWED_RUNNER_JSON/);
});

test('PR-card checks out the default branch tool while preserving the exact PR head and base', t => {
 const workflow = read('.github/workflows/pr-card.yml');
 assert.deepEqual(Object.keys(workflow.on), ['workflow_call']);
 const job = workflow.jobs.refresh;
 assert.deepEqual(job.permissions, {contents:'read', 'pull-requests':'write'});
 assert.match(job.if, /pull_request_target/);
 assert.match(job.if, /workflow_run\.event == 'pull_request'/);
 const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'));
 assert.equal(checkout.with['persist-credentials'], false);
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-card-ref-'));
 t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
 const repo = 'example/repo', head = '1'.repeat(40), base = '2'.repeat(40), tool = '3'.repeat(40);
 const event = path.join(dir, 'event.json'), output = path.join(dir, 'output');
 fs.writeFileSync(event, JSON.stringify({pull_request:{number:4,head:{sha:head}}}));
 const responses = {
  [`repos/${repo}/pulls/4`]: {state:'open',head:{sha:head},base:{sha:base,repo:{full_name:repo}}},
  [`repos/${repo}`]: {default_branch:'release/current'},
  [`repos/${repo}/git/ref/heads/release/current`]: {object:{sha:tool}},
 };
 fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env node\n` +
  `const response = ${JSON.stringify(responses)}[process.argv[3]];\n` +
  `if (!response) process.exit(2);\nconsole.log(JSON.stringify(response));\n`, {mode:0o755});
 const result = spawnSync('bash', ['-e', '-c', job.steps.find(s => s.id === 'target').run], {
  encoding:'utf8', env:{...process.env, PATH:`${dir}:${process.env.PATH}`, GITHUB_REPOSITORY:repo,
   GITHUB_EVENT_PATH:event, GITHUB_EVENT_NAME:'pull_request_target', GITHUB_OUTPUT:output},
 });
 assert.equal(result.status, 0, result.stderr);
 const outputs = Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').map(row => row.split('=')));
 assert.deepEqual(outputs, {prs:'4',head,base,tool});
 assert.equal(checkout.with.ref, '${{ steps.target.outputs.tool }}');
 const refresh = job.steps.at(-1);
 assert.match(refresh.run, /--expected-head/);
 assert.match(refresh.run, /--expected-base/);
 assert.match(refresh.run, /is_relative_to\(root\)/);
 const writers = fs.readdirSync(path.join(root, '.github/workflows'))
   .filter(file => /pull-requests:\s*write/.test(
     fs.readFileSync(path.join(root, '.github/workflows', file), 'utf8')));
 assert.deepEqual(writers, ['pr-card.yml']);
});

test('npm fixture requires a valid lock and enabled scripts', () => {
 const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-gates-'));
 const run = (...args) => {
  const result = spawnSync('npm', args, {cwd, encoding:'utf8', env:{...process.env, npm_config_offline:'true'}});
  assert.ifError(result.error);
  return result.status;
 };
 try {
  for (const dir of ['npm','node']) fs.mkdirSync(path.join(cwd, dir));
  for (const file of ['npm/package.json','npm/package-lock.json','node/smoke.test.cjs']) {
   fs.copyFileSync(path.join(root, 'tests/fixtures', file), path.join(cwd, file));
  }
  const manifest = path.join(cwd, 'npm/package.json');
  assert.equal(run('--prefix','npm','ci'), 0);
  for (const script of ['lint','test','build']) assert.equal(run('--prefix','npm','run',script), 0);
  assert.notEqual(run('--prefix','npm','run','typecheck'), 0);
  fs.writeFileSync(manifest, JSON.stringify({...JSON.parse(fs.readFileSync(manifest)), dependencies:{missing:'1.0.0'}}));
  assert.notEqual(run('--prefix','npm','ci'), 0);
 } finally {
  fs.rmSync(cwd, {recursive:true, force:true});
 }
});

test('canonical gates fit 35 lines and keep cache/install/check contracts', () => {
 const [node, python, secret] = ['node-gates', 'python-gates', 'secret-scan'].map(name => {
  const file = `.github/workflows/${name}.yml`;
  assert.ok(fs.readFileSync(path.join(root, file), 'utf8').trimEnd().split('\n').length <= 35, file);
  return read(file);
 });
 assert.equal(node.on.workflow_call.inputs['node-version'].default, '24');
 const n = node.jobs.gates.steps;
 const fixture = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/node/package.json'), 'utf8'));
 assert.equal(fixture.packageManager, 'pnpm@' + node.on.workflow_call.inputs['pnpm-version'].default);
 assert.equal(n.find(s => s.uses?.startsWith('pnpm/action-setup@')).with.version, '${{ inputs.pnpm-version }}');
 const pm = "${{ inputs.use-npm && 'npm' || 'pnpm' }}";
 const lock = "inputs.use-npm && 'package-lock.json' || 'pnpm-lock.yaml'";
 assert.deepEqual(node.on.workflow_call.inputs['use-npm'], {type:'boolean', default:false});
 assert.equal(n.find(s => s.uses?.startsWith('pnpm/action-setup@')).if, '${{ !inputs.use-npm }}');
 const setup = n.find(s => s.uses?.startsWith('actions/setup-node@')).with;
 assert.equal(setup.cache, pm);
 assert.equal(setup['cache-dependency-path'], '${{ inputs.working-directory }}/${{ ' + lock + ' }}');
 const cache = n.find(s => s.uses?.startsWith('actions/cache@')).with;
 assert.ok(cache.key.endsWith('-${{ github.sha }}'));
 assert.equal(cache.key, cache['restore-keys'] + '${{ github.sha }}');
 assert.ok(cache.key.includes("hashFiles(format('{0}/{1}', inputs.working-directory, " + lock + "))"));
 assert.ok(n.some(s => s.run === "${{ inputs.use-npm && 'npm ci' || 'pnpm install --frozen-lockfile' }}"));
 const jobs = read('.github/workflows/ci.yml').jobs;
 assert.equal(jobs['node-smoke'].with['use-npm'], undefined);
 assert.equal(jobs['npm-smoke'].uses, './.github/workflows/node-gates.yml');
 assert.equal(jobs['npm-smoke'].with['use-npm'], true);
 for (const [name, command, input] of [['Lint','pnpm run lint','lint'], ['Typecheck','pnpm run typecheck','typecheck'], ['Test','pnpm test','tests'], ['Build','pnpm run build','build']]) {
  const step = n.find(s => s.name === name);
  assert.equal(node.on.workflow_call.inputs[`run-${input}`].default, true);
  assert.equal(step.if, '${{ inputs.run-' + input + ' }}');
  if (name === 'Test') {
   // Test runs through the pinned test-scope action; its full-suite command is the old step command.
   assert.match(step.uses, /^UpIceLabs\/ci-workflows\/test-scope@[a-f0-9]{40}$/);
   assert.equal(step.with['full-command'], command.replace(/^pnpm/, () => pm));
   assert.equal(step.with.kind, 'node'); assert.equal(step.with.scope, '${{ inputs.test-scope }}');
  } else assert.equal(step.run, command.replace(/^pnpm/, () => pm));
 }
 const p = python.jobs.gates.steps;
 const uv = p.find(s => s.uses?.startsWith('astral-sh/setup-uv@'));
 assert.equal(uv.with['enable-cache'], true);
 assert.equal(uv.with['activate-environment'], true);
 assert.match(p.find(s => s.name === 'Install').run, /uv sync --locked --active/);
 const pyTest = p.find(s => s.name === 'Test (pytest)');
 assert.match(pyTest.uses, /^UpIceLabs\/ci-workflows\/test-scope@[a-f0-9]{40}$/);
 assert.deepEqual([pyTest.with.kind, pyTest.with.scope, pyTest.with['full-command']], ['python', '${{ inputs.test-scope }}', 'python -m pytest -q']);
 assert.equal(python.on.workflow_call.inputs['test-scope'].default, 'auto');
 assert.equal(node.on.workflow_call.inputs['test-scope'].default, 'auto');
 assert.equal(node.on.workflow_call.inputs['changed-test-command'], undefined);
 const scan = secret.jobs.scan;
 assert.equal(scan.if, undefined);
 assert.equal(scan.steps[0].with['fetch-depth'], 0);
 assert.match(scan.steps.find(s => s.name === 'Install pinned Gitleaks CLI').run, /sha256sum --check --strict/);
 assert.equal(scan.steps.at(-1).if, undefined);
 assert.equal(scan.steps.at(-1).run, 'gitleaks git --redact --log-opts="--all" .');
});

test('Rust workflow runs locked tests and rejects failures, empty and ignored suites', t => {
 const workflow = read('.github/workflows/rust-gates.yml');
 const job = workflow.jobs.gates;
 const ci = read('.github/workflows/ci.yml').jobs['rust-smoke'];
 assert.equal(ci.uses, './.github/workflows/rust-gates.yml');
 assert.equal(ci.with['working-directory'], 'tests/fixtures/rust');
 const cache = job.steps.find(s => s.uses?.startsWith('actions/cache@'));
 assert.equal(cache.with.path, '~/.cargo/registry/cache');
 assert.match(cache.with.key, /runner.os.*runner.arch.*Cargo.lock/);
 assert.equal(cache.with['restore-keys'], undefined);
 const step = job.steps.at(-1);
 assert.equal(step.if, undefined);
 assert.equal(step['continue-on-error'], undefined);
 assert.match(step.run, /cargo test --workspace --locked/);
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-gate-'));
 t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
 fs.cpSync(path.join(root, ci.with['working-directory']), dir, {recursive:true});
 const run = () => spawnSync('bash', ['-c', step.run], {
  cwd:dir, env:{...process.env, RUNNER_TEMP:dir, CARGO_NET_OFFLINE:'true'},
  encoding:'utf8', timeout:60000,
 });
 const green = run();
 assert.equal(green.status, 0, green.stdout + green.stderr);
 for (const source of ['', '#[test] #[ignore] fn unused() {}',
   '#[test] fn works() {} #[test] fn broken() {panic!()}']) {
  fs.writeFileSync(path.join(dir,'src/lib.rs'),source);
  const result = run();
  assert.ok(result.status > 0, result.stdout + result.stderr);
 }
 fs.writeFileSync(path.join(dir,'src/lib.rs'),'#[test] fn works() {}');
 // A passing unit suite must not hide a later failing integration binary.
 fs.mkdirSync(path.join(dir, 'tests'));
 const integration = path.join(dir, 'tests/failure.rs');
 fs.writeFileSync(integration, '#[test] fn later_failure() { panic!() }');
 const mixed = run();
 assert.match(mixed.stdout, /test result: ok.*1 passed/);
 assert.ok(mixed.status > 0);
 fs.unlinkSync(integration);
 fs.unlinkSync(path.join(dir,'Cargo.lock'));
 assert.ok(run().status > 0);
});

test('Rust media setup requires Linux x64 before calling the verified release', () => {
 const workflow = read('.github/workflows/rust-gates.yml');
 assert.deepEqual(workflow.on.workflow_call.inputs['require-ffmpeg'], {type:'boolean', default:false});
 assert.equal(read('.github/workflows/ci.yml').jobs['rust-smoke'].with['require-ffmpeg'], true);
 const steps = workflow.jobs.gates.steps;
 const guard = steps.find(s => s.name === 'Check media runner');
 const setup = steps.find(s => s.name === 'Install verified media tools');
 for (const step of [guard, setup]) {
  assert.equal(step.if, 'inputs.require-ffmpeg');
  assert.equal(step['continue-on-error'], undefined);
 }
 assert.equal(guard.shell, 'bash');
 assert.ok(steps.indexOf(guard) < steps.indexOf(setup));
 assert.ok(steps.indexOf(setup) < steps.indexOf(steps.find(s => s.name === 'Test locked workspace')));
 assert.equal(setup.uses, 'UpIceLabs/ci-workflows/ffmpeg@2787a9e76ad5473c90ee0960bdc6f32861745b0e');
 for (const [os, arch, expected] of [['Linux','X64',0],['Linux','ARM64',1],['macOS','X64',1]]) {
  const result = spawnSync('bash', ['-c', guard.run], {
   timeout:5000, encoding:'utf8', env:{...process.env, RUNNER_OS:os, RUNNER_ARCH:arch},
  });
  assert.equal(result.status, expected, result.stderr);
 }
});

test('Rust dependency tuning is opt-in, keeps workspace settings and propagates test failures', t => {
 const workflow = read('.github/workflows/rust-gates.yml');
 const step = workflow.jobs.gates.steps.at(-1);
 assert.deepEqual(workflow.on.workflow_call.inputs['unoptimized-test-dependencies'], {type:'boolean', default:false});
 assert.equal(step.env.UNOPTIMIZED_TEST_DEPENDENCIES, '${{ inputs.unoptimized-test-dependencies }}');
 assert.equal(read('.github/workflows/ci.yml').jobs['rust-smoke'].with['unoptimized-test-dependencies'], true);
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-profile-'));
 t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
 fs.cpSync(path.join(root, 'tests/fixtures/rust'), dir, {recursive:true});
 fs.mkdirSync(path.join(dir, 'dep/src'), {recursive:true});
 fs.appendFileSync(path.join(dir, 'Cargo.toml'), `
[dependencies]
probe = {path = "dep"}
[profile.dev]
opt-level = 1
[profile.dev.package."*"]
opt-level = 2
`);
 fs.writeFileSync(path.join(dir, 'dep/Cargo.toml'), '[package]\nname="probe"\nversion="0.1.0"\nedition="2021"\n');
 const build = 'fn main(){println!("cargo:rustc-env=COMPILE_LEVEL={}",std::env::var("OPT_LEVEL").unwrap());}';
 for (const f of ['build.rs','dep/build.rs']) fs.writeFileSync(path.join(dir, f),build);
 fs.writeFileSync(path.join(dir,'dep/src/lib.rs'),'pub const LEVEL: &str = env!("COMPILE_LEVEL");');
 fs.writeFileSync(path.join(dir,'src/lib.rs'),`
#[test] fn profile() {
    assert!(cfg!(debug_assertions));
    assert_eq!(env!("COMPILE_LEVEL"), "1");
    assert_eq!(probe::LEVEL, std::env::var("EXPECTED_LEVEL").unwrap());
}
`);
 const lock = spawnSync('cargo',['generate-lockfile','--offline'],{cwd:dir,encoding:'utf8',timeout:30000});
 assert.equal(lock.status,0,lock.stderr);
 const run = (flag,expected) => spawnSync('bash',['-c',step.run],{
  cwd:dir,encoding:'utf8',timeout:60000,
  env:{...process.env,CARGO_NET_OFFLINE:'true',RUNNER_TEMP:dir,
       UNOPTIMIZED_TEST_DEPENDENCIES:flag,EXPECTED_LEVEL:expected},
 });
 for (const [flag,expected] of [['false','2'],['true','0'],['false','2']]) {
  const job=run(flag,expected);
  assert.equal(job.status,0,job.stdout+job.stderr);
  assert.match(job.stdout,/test result: ok\. 1 passed/);
 }
 const failed=run('true','2');
 assert.equal(failed.status,101,failed.stdout+failed.stderr);
 assert.match(failed.stdout,/test result: FAILED/);
});

test('lease action passes inputs through env, never into the script text, and has both modes', () => {
 const action = read('lease/action.yml');
 const step = action.runs.steps[0];
 assert.doesNotMatch(step.run, /\$\{\{/);
 assert.match(step.run, /acquire\|release/);
 for (const key of ['LEASE_MODE','LEASE_RESOURCE','LEASE_TTL','LEASE_WAIT','LEASE_ROOT']) assert.ok(step.env[key], key);
 assert.equal(action.inputs.mode.required, true);
 assert.equal(action.inputs.resource.required, true);
 assert.equal(Number(action.inputs['wait-seconds'].default) > 0, true);
});

test('lease action validates the resource name before touching any path, and release never fails', t => {
 const step = read('lease/action.yml').runs.steps[0];
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-action-'));
 t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
 const run = (mode, resource) => {
  const out = path.join(dir, 'out'), summary = path.join(dir, 'summary');
  fs.writeFileSync(out, ''); fs.writeFileSync(summary, '');
  const result = spawnSync('bash', ['-e','-o','pipefail','-c',step.run], {encoding:'utf8', env:{...process.env,
   LEASE_MODE:mode, LEASE_RESOURCE:resource, LEASE_TTL:'60', LEASE_WAIT:'0', LEASE_ROOT:path.join(dir,'root'),
   RUNNER_TEMP:dir, GITHUB_OUTPUT:out, GITHUB_STEP_SUMMARY:summary, GITHUB_ACTION_PATH:path.join(root,'lease')}});
  return {...result, out:fs.readFileSync(out,'utf8'), summary:fs.readFileSync(summary,'utf8')};
 };
 for (const bad of ['../x', 'a/b', '', '-a', 'a b', 'x'.repeat(65)]) {
  const release = run('release', bad);
  assert.equal(release.status, 0, bad + release.stderr);
  assert.match(release.stderr, /::warning::/);
  assert.equal(release.out + release.summary, '', 'no receipt path built for ' + bad);
  const acquire = run('acquire', bad);
  assert.equal(acquire.status, 2, bad);
  assert.equal(acquire.out + acquire.summary, '');
 }
 assert.equal(run('acquire', 'ok-name').status, 0);
 assert.equal(run('release', 'ok-name').status, 0);
});

test('lease release step passes even when the receipt directory cannot be created', t => {
 const step = read('lease/action.yml').runs.steps[0];
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-action-oserr-'));
 t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
 fs.writeFileSync(path.join(dir, 'file'), 'x');
 const env = {...process.env, LEASE_MODE:'release', LEASE_RESOURCE:'ok', LEASE_TTL:'60', LEASE_WAIT:'0', LEASE_ROOT:'',
  RUNNER_TEMP:path.join(dir, 'file'), GITHUB_OUTPUT:path.join(dir,'out'), GITHUB_STEP_SUMMARY:path.join(dir,'sum'),
  GITHUB_ACTION_PATH:path.join(root,'lease')};
 const release = spawnSync('bash', ['-e','-o','pipefail','-c',step.run], {encoding:'utf8', env});
 assert.equal(release.status, 0, release.stderr);
 assert.match(release.stderr, /::warning::/);
 const acquire = spawnSync('bash', ['-e','-o','pipefail','-c',step.run], {encoding:'utf8', env:{...env, LEASE_MODE:'acquire'}});
 assert.notEqual(acquire.status, 0);
});
