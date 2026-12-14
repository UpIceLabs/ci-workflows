const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const yaml = require('../reachability/node_modules/js-yaml');

const action = path.join(__dirname, '../ffmpeg');
const source = fs.readFileSync(path.join(action, 'install.sh'), 'utf8');
const pins = {
 X64: ['linux64', '41e9c565594c390622cf968d82fa4135d9e9a11d06c1515644288cbc844e3380'],
 ARM64: ['linuxarm64', 'a08c0ee6e1c4e02139344b303002dcc7c37cf125d639f1fbd15dabee40fcb525'],
};

test('composite runs its own code and exercises it in hosted verification', () => {
 const spec = yaml.load(fs.readFileSync(path.join(action,'action.yml'), 'utf8'));
 assert.equal(spec.runs.using, 'composite');
 assert.equal(spec.runs.steps.length, 1);
 assert.equal(spec.runs.steps[0].run, 'bash "$GITHUB_ACTION_PATH/install.sh"');
 const ci = yaml.load(fs.readFileSync(path.join(__dirname,'../.github/workflows/ci.yml'), 'utf8'));
 assert.ok(ci.jobs.verify.steps.some(s => s.uses === './ffmpeg' && !s.if && !s['continue-on-error']));
});

function run(t, arch, fault = '') {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media check-'));
 t.after(() => fs.rmSync(dir,{recursive:true, force:true}));
 const script = (name, ...lines) => fs.writeFileSync(path.join(dir, name),
  ['#!/bin/bash','set -eu', ...lines, ''].join('\n'), {mode:0o755});
 script('curl', 'printf "%s\\n" "$@" > "$RUNNER_TEMP/url"', 'printf sample > "$2"');
 script('tar', 'touch "$RUNNER_TEMP/extracted"', 'mkdir bin', 'cp "$RUNNER_TEMP/fake" bin/ffmpeg',
  'if [[ "$FAULT" != missing ]]; then cp "$RUNNER_TEMP/fake" bin/ffprobe; fi');
 script('fake', 'if [[ "$1" == -version ]]; then [[ "$0" != */"$FAULT" ]]; exit; fi',
  'if [[ "$0" == */ffmpeg ]]; then',
  ' [[ "$*" == *libx264* && "$*" == *aac* && "$FAULT" != encode ]] || exit 1',
  ' touch smoke.mp4', 'else', ' test -f smoke.mp4',
  ' if [[ "$FAULT" != video ]]; then echo h264; fi',
  ' if [[ "$FAULT" != audio ]]; then echo aac; fi', 'fi');
 const digest = createHash('sha256').update('sample').digest('hex');
 const pin = pins[arch]?.[1];
 script('install.sh', pin && fault !== 'digest' ? source.replace(pin, digest) : source);
 const exported = path.join(dir, 'paths');
 const result = spawnSync('bash',['install.sh'],{cwd:dir, encoding:'utf8', timeout:5000, env:{
  ...process.env, PATH:dir+path.delimiter+process.env.PATH, RUNNER_TEMP:dir, RUNNER_ARCH:arch,
  RUNNER_OS:'Linux', GITHUB_PATH:exported, FAULT:fault,
 }});
 assert.ifError(result.error);
 assert.equal(fs.existsSync(path.join(dir,'url')), Boolean(pin));
 assert.equal(fs.existsSync(path.join(dir,'extracted')), Boolean(pin) && fault !== 'digest');
 if (pin) assert.ok(fs.readFileSync(path.join(dir,'url'),'utf8').includes('-'+pins[arch][0]+'-gpl-'));
 if (fault || !pin) {
  assert.ok(result.status > 0, fault + result.stderr);
  assert.equal(fs.existsSync(exported), false);
 } else {
  assert.equal(result.status, 0, result.stderr);
  const bin = fs.readFileSync(exported,'utf8').trim();
  assert.ok(fs.existsSync(path.join(bin,'ffmpeg')));
  assert.ok(fs.existsSync(path.join(bin,'ffprobe')));
 }
}
test('verified media download selects the matching archive and digest', t => {
 for (const arch of Object.keys(pins)) {
  run(t, arch);
  run(t, arch, 'digest');
 }
 run(t, 'X86');
});
test('media failures never publish PATH', t => {
 for (const fault of ['ffmpeg','ffprobe','missing','encode','video','audio']) run(t,'X64',fault);
});
