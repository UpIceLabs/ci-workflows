const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const yaml = require('../reachability/node_modules/js-yaml');
const root = path.resolve(__dirname, '..');
const read = file => yaml.load(fs.readFileSync(path.join(root, file), 'utf8'));

test('desktop gate scans full history before setup and runs all locked checks', () => {
 const {runs} = read('rust-desktop/action.yml');
 assert.equal(runs.using, 'composite');
 const steps = runs.steps;
 assert.deepEqual(steps.map(s=>s.name), ['Check history','Scan for secrets','Install GUI build dependencies','Stable Rust','Cache Rust','Build','Test','Clippy']);
 for (const s of steps) {
  assert.equal(s.if, undefined);
  assert.equal(s['continue-on-error'], undefined);
  if (s.uses) assert.match(s.uses, /@[0-9a-f]{40}$/);
  else assert.equal(s.shell,'bash');
 }
 assert.match(steps[1].run,/sha256sum --check --strict/);
 assert.match(steps[1].run,/gitleaks" git --redact --log-opts="--all" \./);
 assert.match(steps[2].run,/libxkbcommon-dev libwayland-dev libx11-dev libgl1-mesa-dev/);
 assert.equal(steps[3].with.components,'clippy');
 assert.equal(steps[3].with.toolchain,'stable');
 assert.equal(steps[0].id,'history');
 assert.equal(steps[0].env.DEFAULT_BRANCH,'${{ github.event.repository.default_branch }}');
 assert.equal(steps[4].with['save-if'],"${{ steps.history.outputs.save == 'true' }}");
 assert.equal(steps[5].run,'cargo build --locked');
 assert.match(steps[6].run,/cargo test --locked --color never/);
 assert.equal(steps[7].run,'cargo clippy --locked --all-targets');
 const verify=read('.github/workflows/ci.yml').jobs.verify.steps;
 assert.equal(verify[0].with['fetch-depth'],0);
 assert.ok(verify.some(s=>s.uses==='./rust-desktop'));
});

test('desktop gate rejects shallow history, absent locks, empty and failing tests', t => {
 const steps = read('rust-desktop/action.yml').runs.steps;
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'desktop-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const output=path.join(dir,'outputs');
 const run = (index,cwd=dir,event='pull_request',ref='refs/pull/1/merge') => spawnSync('bash',['-eo','pipefail','-c',steps[index].run],{
  cwd,encoding:'utf8',timeout:60000,env:{...process.env,RUNNER_TEMP:dir,CARGO_NET_OFFLINE:'true',
   DEFAULT_BRANCH:'main',GITHUB_EVENT_NAME:event,GITHUB_REF:ref,GITHUB_OUTPUT:output}
 });
 fs.cpSync(path.join(root,'tests/fixtures/rust'),dir,{recursive:true});
 const git=(...args)=>assert.equal(spawnSync('git',args,{cwd:dir}).status,0);
 assert.equal(run(0).status,1);
 git('init','-q');
 git('add','.');
 git('-c','user.name=test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','fixture');
 git('clone','-q','--depth=1',require('node:url').pathToFileURL(dir).href,'shallow');
 for(const [event,ref,save] of [
  ['push','refs/heads/main',true],['push','refs/heads/Main',false],
  ['push','refs/tags/main',false],['pull_request','refs/heads/main',false],
 ]){
  fs.writeFileSync(output,'');
  assert.equal(run(0,dir,event,ref).status,0);
  assert.equal(fs.readFileSync(output,'utf8').trim(),'save='+save);
 }
 assert.equal(run(0,path.join(dir,'shallow')).status,1);
 for(const index of [5,6,7]){
  const r=run(index);
  assert.equal(r.status,0,r.stdout+r.stderr);
 }
 fs.writeFileSync(path.join(dir,'src/lib.rs'),'');
 assert.equal(run(6).status,1);
 fs.writeFileSync(path.join(dir,'src/lib.rs'),'#[test] fn fail(){panic!()}');
 assert.equal(run(6).status,101);
 fs.unlinkSync(path.join(dir,'Cargo.lock'));
 assert.equal(run(5).status,101);
});
