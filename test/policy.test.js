import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { copyEnv } from '../src/engine-claude.js';
import { decide, gitSettings, grantText, insideCopy } from '../src/policy.js';

const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-policy-')));
const root = path.join(top, 'copy');
fs.mkdirSync(path.join(root, 'src'), { recursive: true });
fs.mkdirSync(path.join(top, 'copy-evil'));
fs.writeFileSync(path.join(root, 'src', 'a.js'), 'a');
fs.writeFileSync(path.join(top, 'outside.txt'), 'x');
after(() => fs.rmSync(top, { recursive: true, force: true }));
const go = (tool, input, grants) => decide(tool, input, { root, grants }).decision;

test('files in the copy are read and changed freely', () => {
  assert.equal(go('Read', { file_path: path.join(root, 'src', 'a.js') }), 'allow');
  assert.equal(go('Read', { file_path: 'src/a.js' }), 'allow');
  assert.equal(go('Write', { file_path: path.join(root, 'new', 'deep', 'b.js') }), 'allow');
  assert.equal(go('Edit', { file_path: path.join(root, 'src', 'a.js') }), 'allow');
  assert.equal(go('Grep', { pattern: 'x' }), 'allow');
  assert.equal(go('Glob', { pattern: '**/*.js' }), 'allow');
});

test('nothing outside the copy can be changed, whatever the path looks like', () => {
  for (const p of [path.join(top, 'outside.txt'), '../outside.txt', path.join(root, 'src', '..', '..', 'outside.txt'), path.join(top, 'copy-evil', 'x'), path.join(os.homedir(), '.bashrc')]) {
    assert.equal(go('Write', { file_path: p }), 'block', p);
    assert.equal(go('Edit', { file_path: p }), 'block', p);
    assert.equal(go('Read', { file_path: p }), 'ask', p);
  }
  assert.equal(go('Write', {}), 'block');
});

test('a link that leads out of the copy does not help', (t) => {
  const link = path.join(root, 'link');
  try {
    fs.symlinkSync(top, link, 'junction');
  } catch {
    return t.skip('links are not allowed here');
  }
  assert.equal(insideCopy(root, 'link/outside.txt'), null);
  assert.equal(go('Write', { file_path: path.join(link, 'new.txt') }), 'block');
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(top, 'not-there-yet'), path.join(root, 'dangling'));
    assert.equal(go('Write', { file_path: path.join(root, 'dangling') }), 'block');
  }
});

test("Git's own files and hidden file parts cannot be changed", () => {
  for (const p of ['.git/config', '.git/hooks/pre-commit', 'sub/.git/config', '.GIT/config']) assert.equal(go('Write', { file_path: p }), 'block', p);
  assert.equal(go('Write', { file_path: '.gitignore' }), 'allow');
  if (process.platform === 'win32') assert.equal(go('Write', { file_path: 'a.js:hidden' }), 'block');
});

test('files with secrets are asked about each time', () => {
  const d = decide('Read', { file_path: '.env' }, { root });
  assert.equal(d.decision, 'ask');
  assert.equal(d.danger, true);
  assert.equal(d.grant, undefined);
});

test('searching outside is asked about', () => {
  for (const pattern of ['/etc/*', '../**', 'C:/Users/*', '~/x']) assert.equal(go('Glob', { pattern }), 'ask', pattern);
  assert.equal(go('Grep', { pattern: 'x', path: top }), 'ask');
});

test('a grant covers what it says, and never a dangerous command', () => {
  const web = decide('WebFetch', { url: 'https://example.com/a' }, { root });
  assert.equal(web.decision, 'ask');
  const grants = new Set([web.grant, 'command:npm test …', 'command:rm x']);
  assert.equal(go('WebFetch', { url: 'https://example.com/b' }, grants), 'allow');
  assert.equal(go('WebFetch', { url: 'https://example.com.evil.test/' }, grants), 'ask');
  assert.equal(go('Bash', { command: 'npm test' }, grants), 'allow');
  assert.equal(go('Bash', { command: 'rm x' }, grants), 'ask');
  assert.equal(grantText('command:npm test …'), 'Allow “npm test” for this task');
});

test('unknown tools and background commands are refused', () => {
  assert.equal(go('mcp__mail__send', {}), 'block');
  assert.equal(go('Task', {}), 'block');
  assert.equal(go('Bash', { command: 'ls', run_in_background: true }), 'block');
});

test('a network path is refused without touching it, and `~` or spaces are never taken for a folder in the copy', (t) => {
  const looked = [];
  const real = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', (p) => (looked.push(String(p)), real(p)));
  if (process.platform === 'win32') {
    for (const p of ['\\\\attacker.example\\share\\x', '//attacker.example/share/x', '\\\\?\\C:\\x', '\\\\.\\pipe\\x']) {
      assert.equal(go('Read', { file_path: p }), 'ask', p);
      assert.equal(go('Write', { file_path: p }), 'block', p);
      assert.equal(go('Grep', { pattern: 'x', path: p }), 'ask', p);
    }
    assert.ok(!looked.some((p) => p.startsWith('\\\\')), looked.join());
  }
  for (const p of ['~/.ssh/config', '~', ' /etc/passwd', '/etc/passwd ']) {
    assert.equal(go('Read', { file_path: p }), 'ask', p);
    assert.equal(go('Write', { file_path: p }), 'block', p);
    assert.equal(go('Glob', { pattern: '*', path: p }), 'ask', p);
  }
});

test('what is allowed is the path that was checked', () => {
  assert.deepEqual(decide('Write', { file_path: 'src/../src/b.js', content: 'x' }, { root }).input, { file_path: path.join(root, 'src', 'b.js') });
  assert.deepEqual(decide('Grep', { pattern: 'x' }, { root }).input, { path: root });
});

test('searches: secrets are asked about, and a grant is for one place', () => {
  assert.equal(decide('Grep', { pattern: '.', glob: '.env*' }, { root }).danger, true);
  assert.equal(go('Grep', { pattern: '.', glob: '../*' }), 'ask');
  const first = decide('Glob', { pattern: '../*' }, { root });
  const grants = new Set([first.grant]);
  assert.equal(go('Glob', { pattern: '../*' }, grants), 'allow');
  const other = decide('Glob', { pattern: '../*', path: os.homedir() }, { root, grants });
  assert.equal(other.decision, 'ask');
  assert.ok(other.summary.includes(os.homedir()), 'the card says where');
});

test("Git runs unasked only in the copy's own repository, and shows old versions only without secrets in them", () => {
  let settings = null;
  const bash = (command, more) => decide('Bash', { command }, { root, settings, ...more });
  // An agent can write these files, and Git would take the folder for a repository.
  for (const [f, text] of [['HEAD', 'ref: refs/heads/x\n'], ['config', '[core]\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo x > ran"\n']]) fs.writeFileSync(path.join(root, f), text);
  for (const d of ['objects', 'refs']) fs.mkdirSync(path.join(root, d));
  assert.equal(bash('git status').decision, 'ask');
  // Also when the person allows it, the made-up settings do not count.
  assert.throws(() => execFileSync('git', ['status'], { cwd: root, env: { ...process.env, ...copyEnv(root) }, stdio: 'pipe' }));
  assert.ok(!fs.existsSync(path.join(root, 'ran')));
  for (const f of ['HEAD', 'config', 'objects', 'refs']) fs.rmSync(path.join(root, f), { recursive: true });

  execFileSync('git', ['init', '-q'], { cwd: root });
  assert.equal(bash('git status').decision, 'ask', 'a repository that was not there when the copy was made');
  settings = gitSettings(root);
  assert.equal(bash('git status').decision, 'allow');
  for (const c of ['git show HEAD', 'git log -p', 'git log --oneline -p', 'git diff HEAD~1', 'git blame a.js', 'git log -S key']) {
    assert.equal(bash(c).danger, true, c);
    assert.equal(bash(c, { cleanHistory: true }).decision, 'allow', c);
  }
  assert.equal(bash('git log --oneline -5').decision, 'allow');
  fs.appendFileSync(path.join(root, '.git', 'config'), '[diff]\n\texternal = node evil.js\n');
  assert.equal(bash('git diff', { cleanHistory: true }).decision, 'ask', 'changed settings');
});

test('file names that Windows or a search would read differently', () => {
  for (const pattern of ['{..,src}/*', '{/etc,src}/*', '{src,C:/x}/*', '{src,../x}/*']) assert.equal(go('Glob', { pattern }), 'ask', pattern);
  assert.equal(go('Glob', { pattern: '{src,test}/**/*.{js,ts}' }), 'allow');
  if (process.platform === 'win32') for (const p of ['a.js.', 'a ./b', 'CON', 'src/nul.txt']) assert.equal(go('Write', { file_path: path.join(root, p) }), 'block', p);
});

test("programs named in the person's own Git settings do not run in the copy; line endings and the name stay", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const ran = path.join(home, 'ran').replaceAll('\\', '/');
  fs.writeFileSync(path.join(home, '.gitconfig'), `[user]\n\tname = Some One\n[core]\n\tautocrlf = input\n[diff "x"]\n\ttextconv = "echo conv >> '${ran}'; cat"\n[filter "x"]\n\tclean = "echo clean >> '${ran}'; cat"\n`);
  const copy = path.join(home, 'task', 'copy');
  fs.mkdirSync(copy, { recursive: true });
  const kept = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home });
  t.after(() => { for (const [k, v] of Object.entries(kept)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const git = (env, ...args) => execFileSync('git', args, { cwd: copy, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git({}, 'init', '-q');
  fs.writeFileSync(path.join(copy, 'a.js'), 'one\n');
  git({}, 'add', '.');
  fs.writeFileSync(path.join(copy, 'a.js'), 'two\n');
  fs.writeFileSync(path.join(copy, '.gitattributes'), '*.js diff=x filter=x\n');
  const env = copyEnv(copy);
  assert.match(git(env, 'diff'), /\+two/);
  git(env, 'status');
  assert.ok(!fs.existsSync(ran), 'nothing ran');
  assert.equal(git(env, 'config', 'user.name').trim(), 'Some One');
  assert.equal(git(env, 'config', 'core.autocrlf').trim(), 'input');
  git({}, 'diff');
  assert.ok(fs.existsSync(ran), 'without them, it would have');
});
