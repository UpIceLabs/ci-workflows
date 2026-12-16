// kind: rust. These use a real `cargo metadata` on a throwaway workspace, so cargo must be on PATH.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const dirAction = path.resolve(__dirname, '../test-scope');
const GIT_ENV = {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'};
const git = (cwd, ...args) => {
 const r = spawnSync('git', ['-c','user.email=t@example.com','-c','user.name=t','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args], {cwd, encoding:'utf8', env: GIT_ENV});
 assert.equal(r.status, 0, r.stderr);
 return r.stdout.trim();
};

// core <- mid <- app; tester has core as a dev-dependency only; mhelp <- macros (proc-macro) <- usesmacros;
// standalone has nothing. `root` puts the workspace below the repository root.
const crate = (name, deps = {}, {devDeps = {}, procMacro = false} = {}) => {
 const dep = o => Object.entries(o).map(([n, p]) => `${n} = { path = "${p}" }`).join('\n');
 return {
  [`${name}/Cargo.toml`]: `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\npublish = false\n` +
   (procMacro ? '[lib]\nproc-macro = true\n' : '') + `[dependencies]\n${dep(deps)}\n[dev-dependencies]\n${dep(devDeps)}\n`,
  [`${name}/src/lib.rs`]: `pub fn ${name}() {}\n`,
 };
};
const WORKSPACE = {
 'Cargo.toml': '[workspace]\nresolver = "2"\nmembers = ["core", "mid", "app", "tester", "mhelp", "macros", "usesmacros", "standalone"]\n',
 ...crate('core'), ...crate('mid', {core: '../core'}), ...crate('app', {mid: '../mid'}),
 ...crate('tester', {}, {devDeps: {core: '../core'}}),
 ...crate('mhelp'), ...crate('macros', {mhelp: '../mhelp'}, {procMacro: true}), ...crate('usesmacros', {macros: '../macros'}),
 ...crate('standalone'),
};
function fixture(t, change, {root = '', seed = WORKSPACE} = {}) {
 const base = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-rs-'));
 t.after(() => fs.rmSync(base, {recursive:true, force:true}));
 const origin = path.join(base, 'origin'); fs.mkdirSync(origin);
 git(origin, 'init', '-q', '-b', 'main', '--template=');
 const write = (dir, files) => { for (const [n, body] of Object.entries(files)) {
  const p = path.join(dir, root, n); fs.mkdirSync(path.dirname(p), {recursive:true}); fs.writeFileSync(p, body);
 } };
 write(origin, {...seed, 'README.md': 'base\n'});
 git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'base');
 const baseSha = git(origin, 'rev-parse', 'HEAD');
 const work = path.join(base, 'work');
 git(base, 'clone', '-q', '--template=', origin, work);
 write(work, change);
 git(work, 'add', '-A'); git(work, 'commit', '-qm', 'change');
 return {work: path.join(work, root), baseSha, temp: fs.mkdtempSync(path.join(base, 'tmp-'))};
}
const select = (f, env = {}, extraEnv = {}) => {
 const out = path.join(f.temp, 'output'); fs.writeFileSync(out, '');
 const r = spawnSync('bash', [path.join(dirAction, 'select.sh')], {cwd: f.work, encoding:'utf8',
  env: {PATH: process.env.PATH, HOME: process.env.HOME, CARGO_HOME: process.env.CARGO_HOME ?? path.join(os.homedir(), '.cargo'),
   RUSTUP_HOME: process.env.RUSTUP_HOME ?? path.join(os.homedir(), '.rustup'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
   RUNNER_TEMP: f.temp, GITHUB_OUTPUT: out, TOKEN: 'x', KIND: 'rust', SCOPE: 'auto', EVENT: 'pull_request', BASE_SHA: f.baseSha, ...env, ...extraEnv}});
 assert.equal(r.status, 0, r.stdout + r.stderr);
 const o = Object.fromEntries(fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => l.split(/=(.*)/s).slice(0, 2)));
 o.selected = fs.readFileSync(path.join(f.temp, 'rust-packages.txt'), 'utf8').split('\n').filter(Boolean);
 o.log = r.stdout;
 return o;
};

test('rust: cargo is available for these tests', () => {
 assert.equal(spawnSync('cargo', ['--version']).status, 0, 'cargo must be on PATH; a skipped rust suite is not a pass');
});

const NARROW = [
 // changed file -> packages tested: the owner plus every workspace package that depends on it
 [{'core/src/lib.rs': 'pub fn core() { let _ = 1; }\n'}, ['app', 'core', 'mid', 'tester']],
 [{'mid/src/lib.rs': '// changed\n'}, ['app', 'mid']],
 [{'app/src/lib.rs': '// changed\n'}, ['app']],
 [{'standalone/src/lib.rs': '// changed\n'}, ['standalone']],
 [{'standalone/src/lib.rs': '//\n', 'app/src/lib.rs': '//\n'}, ['app', 'standalone']],
];
for (const [change, want] of NARROW) {
 test(`rust: ${Object.keys(change).join(' + ')} selects ${want.join(', ')}`, t => {
  const out = select(fixture(t, change));
  assert.equal(out.effective, 'changed', out.log); assert.equal(out.reason, '');
  assert.deepEqual(out.selected, want); assert.equal(out.packages, String(want.length));
 });
}

const FALL_OPEN = [
 ['a proc-macro crate changed', {'macros/src/lib.rs': '// changed\n'}, 'proc-macro-crate-affected'],
 ['a dependency of a proc-macro crate changed', {'mhelp/src/lib.rs': '// changed\n'}, 'proc-macro-crate-affected'],
 ['a build.rs was added', {'standalone/build.rs': 'fn main() {}\n'}, 'build-script-changed'],
 ['the workspace manifest changed', {'Cargo.toml': WORKSPACE['Cargo.toml'] + '# x\n'}, 'workspace-manifest-or-lockfile-changed'],
 ['a member manifest changed', {'core/Cargo.toml': WORKSPACE['core/Cargo.toml'] + '# x\n'}, 'workspace-manifest-or-lockfile-changed'],
 ['the lockfile changed', {'Cargo.lock': '# lock\n'}, 'workspace-manifest-or-lockfile-changed'],
 ['rust-toolchain.toml changed', {'rust-toolchain.toml': '[toolchain]\nchannel = "stable"\n'}, 'toolchain-or-cargo-config-changed'],
 ['a legacy rust-toolchain file changed', {'rust-toolchain': 'stable\n'}, 'toolchain-or-cargo-config-changed'],
 ['.cargo/config.toml changed', {'.cargo/config.toml': '[build]\n'}, 'toolchain-or-cargo-config-changed'],
 ['a workflow changed', {'.github/workflows/ci.yml': 'on: push\n', 'core/src/lib.rs': '//\n'}, 'shared-config-changed'],
 ['rustfmt.toml changed', {'rustfmt.toml': 'edition = "2021"\n'}, 'shared-config-changed'],
 ['a non-Rust file changed, even inside a package', {'standalone/tests/data/input.txt': 'fixture\n'}, 'non-rust-file-changed'],
 ['a non-Rust file no package owns changed', {'README.md': 'changed\n', 'core/src/lib.rs': '//\n'}, 'non-rust-file-changed'],
 ['a .rs file no package owns changed', {'scripts/gen.rs': 'fn main() {}\n'}, 'file-outside-workspace-packages'],
];
for (const [name, change, reason] of FALL_OPEN) {
 test(`rust: falls open to full when ${name}`, t => {
  const out = select(fixture(t, change));
  assert.equal(out.effective, 'full', out.log); assert.equal(out.reason, reason);
  assert.deepEqual(out.selected, []);
 });
}

test('rust: cargo metadata failure falls open', t => {
 // A real failure: the directory is not a cargo project at all.
 let f = fixture(t, {'src/lib.rs': '//\n'}, {seed: {'src/lib.rs': '\n'}});
 let out = select(f);
 assert.equal(out.effective, 'full'); assert.equal(out.reason, 'cargo-metadata-failed');
 // A cargo that exits non-zero on a valid workspace.
 f = fixture(t, {'core/src/lib.rs': '//\n'});
 const bin = fs.mkdtempSync(path.join(f.temp, 'bin-'));
 fs.writeFileSync(path.join(bin, 'cargo'), '#!/bin/sh\necho broken >&2\nexit 101\n', {mode:0o755});
 out = select(f, {PATH: `${bin}:${process.env.PATH}`});
 assert.equal(out.effective, 'full'); assert.equal(out.reason, 'cargo-metadata-failed');
});

test('rust: unreadable metadata or a missing python3 falls open', t => {
 let f = fixture(t, {'core/src/lib.rs': '//\n'});
 const bin = fs.mkdtempSync(path.join(f.temp, 'bin-'));
 fs.writeFileSync(path.join(bin, 'cargo'), '#!/bin/sh\necho "{not json"\n', {mode:0o755});
 let out = select(f, {PATH: `${bin}:${process.env.PATH}`});
 assert.equal(out.effective, 'full'); assert.equal(out.reason, 'cargo-metadata-unreadable');
 // PATH holding every tool select.sh uses except python3
 f = fixture(t, {'core/src/lib.rs': '//\n'});
 const tools = fs.mkdtempSync(path.join(f.temp, 'tools-'));
 for (const tool of ['bash', 'git', 'cargo', 'tr', 'wc', 'awk', 'grep', 'base64', 'dirname', 'head', 'cat', 'mv', 'sh', 'rustc']) {
  const which = spawnSync('bash', ['-c', `command -v ${tool}`], {encoding:'utf8'}).stdout.trim();
  if (which) fs.symlinkSync(which, path.join(tools, tool));
 }
 out = select(f, {PATH: tools});
 assert.equal(out.effective, 'full', out.log); assert.equal(out.reason, 'python3-unavailable');
});

test('rust: non-pull_request events and scope full never narrow', t => {
 const f = fixture(t, {'core/src/lib.rs': '//\n'});
 for (const EVENT of ['push', 'merge_group', 'schedule', 'workflow_dispatch'])
  assert.equal(select(f, {EVENT}).reason, `event-${EVENT}`);
 assert.equal(select(f, {SCOPE: 'full'}).effective, 'full');
});

test('rust: a workspace below the repository root narrows with names relative to it', t => {
 let f = fixture(t, {'core/src/lib.rs': '//\n'}, {root: 'rs'});
 let out = select(f);
 assert.equal(out.effective, 'changed', out.log); assert.deepEqual(out.selected, ['app', 'core', 'mid', 'tester']);
 f = fixture(t, {'core/src/lib.rs': '//\n', '../web/x.ts': '//\n'}, {root: 'rs'});
 out = select(f);
 assert.equal(out.effective, 'full'); assert.equal(out.reason, 'outside-working-directory');
});

test('rust: a package nested inside another package owns its own files', t => {
 const nested = {'Cargo.toml': '[workspace]\nresolver = "2"\nmembers = ["outer", "outer/inner"]\n', ...crate('outer')};
 for (const [k, v] of Object.entries(crate('inner'))) nested[`outer/${k}`] = v;   // inner lives inside outer's directory
 const f = fixture(t, {'outer/inner/src/lib.rs': '//\n'}, {seed: nested});
 const out = select(f);
 assert.equal(out.effective, 'changed', out.log); assert.deepEqual(out.selected, ['inner']);
});

const runStep = (effective, packages, extra = {}) => t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-rs-run-'));
 t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
 const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
 fs.writeFileSync(path.join(bin, 'cargo'), '#!/bin/sh\nfor a in "$@"; do printf "ARG<%s>\\n" "$a"; done\n', {mode:0o755});
 fs.writeFileSync(path.join(dir, 'changed-files.txt'), 'x.rs\n'); fs.writeFileSync(path.join(dir, 'changed-files.z'), 'x.rs\0');
 fs.writeFileSync(path.join(dir, 'rust-packages.txt'), packages.map(p => p + '\n').join(''));
 return spawnSync('bash', [path.join(dirAction, 'run.sh')], {cwd: dir, encoding:'utf8',
  env: {PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, KIND: 'rust', EFFECTIVE: effective, CHANGED_COMMAND: '', FULL_COMMAND: 'echo FULL', ...extra}});
};
test('rust run: changed scope tests exactly the selected packages, locked', t => {
 const r = runStep('changed', ['app', 'core'])(t);
 assert.equal(r.status, 0, r.stderr);
 assert.deepEqual(r.stdout.trim().split('\n'), ['ARG<test>', 'ARG<--locked>', 'ARG<--color>', 'ARG<never>', 'ARG<-p>', 'ARG<app>', 'ARG<-p>', 'ARG<core>']);
});
test('rust run: no packages or full scope runs the full command; a custom command sees RUST_PACKAGES', t => {
 assert.match(runStep('changed', [])(t).stdout, /no safe changed selection[\s\S]*FULL/);
 assert.equal(runStep('full', ['app'])(t).stdout.trim(), 'FULL');
 const r = runStep('changed', ['app', 'core'], {CHANGED_COMMAND: 'tr "\\n" , < "$RUST_PACKAGES"; exit 5'})(t);
 assert.equal(r.stdout, 'app,core,'); assert.equal(r.status, 5);
});
test('rust run: a failing cargo test keeps its exit code', t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-rs-fail-'));
 t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
 fs.writeFileSync(path.join(dir, 'cargo'), '#!/bin/sh\nexit 101\n', {mode:0o755});
 fs.writeFileSync(path.join(dir, 'rust-packages.txt'), 'core\n'); fs.writeFileSync(path.join(dir, 'changed-files.z'), 'x.rs\0');
 const r = spawnSync('bash', [path.join(dirAction, 'run.sh')], {cwd: dir, encoding:'utf8',
  env: {PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, KIND: 'rust', EFFECTIVE: 'changed', CHANGED_COMMAND: '', FULL_COMMAND: 'echo FULL'}});
 assert.equal(r.status, 101); assert.doesNotMatch(r.stdout, /FULL/);
});

test('rust_select: duplicate or unsafe package names fall open', t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-rs-meta-'));
 t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
 const pkg = (id, name, sub) => ({id, name, manifest_path: path.join(dir, sub, 'Cargo.toml'), targets: [{kind: ['lib']}], dependencies: []});
 const run = packages => {
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({packages, workspace_members: packages.map(p => p.id)}));
  fs.writeFileSync(path.join(dir, 'changed.z'), 'a/src/lib.rs\0');
  return spawnSync('python3', ['-I', path.join(dirAction, 'rust_select.py'), path.join(dir, 'meta.json'), path.join(dir, 'changed.z'), path.join(dir, 'out.txt')], {cwd: dir, encoding:'utf8'});
 };
 let r = run([pkg('1', 'same', 'a'), pkg('2', 'same', 'b')]);
 assert.equal(r.status, 3); assert.equal(r.stdout.trim(), 'ambiguous-package-names');
 r = run([pkg('1', 'bad name', 'a')]);
 assert.equal(r.status, 3); assert.equal(r.stdout.trim(), 'ambiguous-package-names');
 r = run([pkg('1', 'ok', 'a')]);
 assert.equal(r.status, 0, r.stderr); assert.equal(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8'), 'ok\n');
});

// Review F1: a crate reads a sibling's fixture with include_str!; a root package owns every loose file.
test('rust: a fixture another crate reads falls open, never credited to its owner (F1)', t => {
 const seed = {...WORKSPACE, 'app/src/lib.rs': 'pub const X: &str = include_str!("../../standalone/fixtures/x.txt");\n', 'standalone/fixtures/x.txt': 'a\n'};
 const out = select(fixture(t, {'standalone/fixtures/x.txt': 'b\n'}, {seed}));
 assert.equal(out.effective, 'full', out.log); assert.equal(out.reason, 'non-rust-file-changed');
});
test('rust: with a root package, a loose data file still falls open (F1)', t => {
 const seed = {'Cargo.toml': '[package]\nname = "rootpkg"\nversion = "0.1.0"\nedition = "2021"\npublish = false\n[workspace]\nmembers = ["core"]\n',
  'src/lib.rs': '\n', 'fixtures/x.txt': 'a\n', ...crate('core')};
 let out = select(fixture(t, {'fixtures/x.txt': 'b\n'}, {seed}));
 assert.equal(out.effective, 'full', out.log); assert.equal(out.reason, 'non-rust-file-changed');
 out = select(fixture(t, {'core/src/lib.rs': '//\n'}, {seed}));
 assert.equal(out.effective, 'changed', out.log); assert.deepEqual(out.selected, ['core']);
});
// Review F2: [patch] or [replace] turns a member into a path-less dependency in cargo metadata --no-deps.
for (const [label, extra] of [['[patch.crates-io]', '[patch.crates-io]\ncore = { path = "core" }\n'], ['[replace]', '[replace]\n"core:0.1.0" = { path = "core" }\n']]) {
 test(`rust: a path-less dependency named like a member falls open (${label}, F2)`, t => {
  const seed = {...WORKSPACE, 'Cargo.toml': WORKSPACE['Cargo.toml'] + extra,
   'mid/Cargo.toml': WORKSPACE['mid/Cargo.toml'].replace('core = { path = "../core" }', 'core = "0.1"')};
  const out = select(fixture(t, {'core/src/lib.rs': '//\n'}, {seed}));
  assert.equal(out.effective, 'full', out.log); assert.equal(out.reason, 'non-path-dependency-on-member');
 });
}
test('rust: a renamed path dependency still links by directory and narrows', t => {
 const seed = {...WORKSPACE, 'mid/Cargo.toml': WORKSPACE['mid/Cargo.toml'].replace('core = { path = "../core" }', 'kern = { package = "core", path = "../core" }')};
 const out = select(fixture(t, {'core/src/lib.rs': '//\n'}, {seed}));
 assert.equal(out.effective, 'changed', out.log); assert.deepEqual(out.selected, ['app', 'core', 'mid', 'tester']);
});
// A .rs file pulled into another crate by include! or #[path] is that crate's code too.
const CROSS = [
 ['include! of a sibling crate file', 'include!("../../standalone/src/lib.rs");\n', 'cross-crate-source-include'],
 ['#[path] module from a sibling crate', '#[path = "../../standalone/src/lib.rs"]\nmod shared;\n', 'cross-crate-source-include'],
 ['CARGO_MANIFEST_DIR concat into a sibling', 'include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../standalone/src/lib.rs"));\n', 'cross-crate-source-include'],
 ['an include whose path is computed', 'macro_rules! p { () => { "x.rs" } }\ninclude!(p!());\n', 'unresolved-source-include'],
];
for (const [name, body, reason] of CROSS) {
 test(`rust: ${name} falls open when the included file changes`, t => {
  const out = select(fixture(t, {'standalone/src/lib.rs': '// changed\n'}, {seed: {...WORKSPACE, 'app/src/lib.rs': body}}));
  assert.equal(out.effective, 'full', out.log); assert.equal(out.reason, reason);
 });
}
test('rust: includes that stay inside their crate or use OUT_DIR still narrow', t => {
 const app = 'include!("gen.rs");\n#[path = "inner/m.rs"]\nmod m;\ninclude!(concat!(env!("OUT_DIR"), "/b.rs"));\n' +
  'const _: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/src/gen.rs"));\n';
 // standalone is never selected below, so its includes are scanned and must all resolve inside it or to OUT_DIR
 const seed = {...WORKSPACE, 'app/src/gen.rs': '\n', 'standalone/src/lib.rs': app.replaceAll('/src/gen.rs', '/src/lib.rs'),
  'standalone/src/gen.rs': '\n', 'standalone/src/inner/m.rs': '\n'};
 const out = select(fixture(t, {'app/src/gen.rs': '// changed\n'}, {seed}));
 assert.equal(out.effective, 'changed', out.log); assert.deepEqual(out.selected, ['app']);
});
