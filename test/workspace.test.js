import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { rows } from '../web/diff.js';
import { approve, changes, checkProject, conflicts, makeCopy, patchOf, undo } from '../src/workspace.js';

const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-work-')));
after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
const WIN = process.platform === 'win32';
let n = 0;
const sh = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const write = (text, ...p) => {
  fs.mkdirSync(path.dirname(path.join(...p)), { recursive: true });
  fs.writeFileSync(path.join(...p), text);
};
/** A project with a commit, uncommitted work, an ignored file, a secret and mixed line endings. */
async function setup({ repo = true } = {}) {
  const project = path.join(top, `project-${++n}`);
  write('one\r\ntwo\r\n', project, 'crlf.txt');
  write('one\ntwo\n', project, 'src', 'lf.js');
  write('old\n', project, 'gone.txt');
  write('* text=auto\n', project, '.gitattributes');
  write('ignored/\n', project, '.gitignore');
  if (repo) {
    sh(project, 'init', '-q');
    sh(project, 'add', '-A');
    sh(project, 'commit', '-qm', 'first');
  }
  write('uncommitted\n', project, 'src', 'lf.js');
  write('KEY=1\n', project, '.env');
  write('x', project, 'ignored', 'big.bin');
  const dir = path.join(top, `task-${n}`);
  return { project, dir, ...(await makeCopy(project, dir)) };
}
const all = async (s, base = s.base) => {
  const c = await changes(s.dir, base);
  const saved = [];
  return { c, saved, result: await approve(s.project, s.dir, base, c.tree, c.files, async (r) => void saved.push(structuredClone(r))) };
};

test('the copy has the uncommitted work and the history, without secrets, ignored files or a remote', async () => {
  const s = await setup();
  assert.equal(read(s.copy, 'src', 'lf.js'), 'uncommitted\n');
  assert.equal(read(s.copy, 'crlf.txt'), 'one\r\ntwo\r\n');
  assert.ok(!fs.existsSync(path.join(s.copy, '.env')));
  assert.ok(!fs.existsSync(path.join(s.copy, 'ignored')));
  assert.deepEqual(s.leftOut, ['.env']);
  assert.match(sh(s.copy, 'log', '--oneline'), /first/);
  assert.equal(sh(s.copy, 'remote').trim(), '');
  assert.deepEqual((await changes(s.dir, s.base)).files, []);
});

test('a folder without Git works too', async () => {
  const s = await setup({ repo: false });
  assert.deepEqual(s.leftOut, ['.env']);
  write('new\n', s.copy, 'a.txt');
  const { result } = await all(s);
  assert.ok(result.receipt);
  assert.equal(read(s.project, 'a.txt'), 'new\n');
});

test('working in the copy never changes the project; approving brings exactly the changes, undo takes them back', async () => {
  const s = await setup();
  write('one\r\nTWO\r\n', s.copy, 'crlf.txt');
  write('new\n', s.copy, 'deep', 'er', 'new file.txt');
  fs.rmSync(path.join(s.copy, 'gone.txt'));
  sh(s.copy, 'add', '-A');
  sh(s.copy, 'commit', '-qm', 'the agent may commit');
  assert.equal(read(s.project, 'crlf.txt'), 'one\r\ntwo\r\n');

  const { c, saved, result } = await all(s);
  assert.deepEqual(c.files.map((f) => `${f.status} ${f.path} +${f.added} -${f.removed}`), ['M crlf.txt +1 -1', 'A deep/er/new file.txt +1 -0', 'D gone.txt +0 -1']);
  assert.match((await patchOf(s.dir, s.base, c.tree, 'crlf.txt')).patch, /^@@ .*\n one\r\n-two\r\n\+TWO\r\n$/);
  assert.equal(read(s.project, 'crlf.txt'), 'one\r\nTWO\r\n');
  assert.equal(read(s.project, 'deep', 'er', 'new file.txt'), 'new\n');
  assert.ok(!fs.existsSync(path.join(s.project, 'gone.txt')));
  assert.equal(saved.length, 2, 'the receipt is stored before the first write');
  assert.equal(sh(s.project, 'log', '--oneline').trim().split('\n').length, 1, 'no commit in the project');
  assert.deepEqual((await changes(s.dir, result.receipt.next)).files, []);

  assert.deepEqual(await undo(s.project, s.dir, result.receipt), { kept: [], failed: [] });
  assert.equal(read(s.project, 'crlf.txt'), 'one\r\ntwo\r\n');
  assert.equal(read(s.project, 'gone.txt'), 'old\n');
  assert.ok(!fs.existsSync(path.join(s.project, 'deep')));
});

test('a file changed in the project meanwhile stops the whole approval', async () => {
  const s = await setup();
  write('agent\n', s.copy, 'src', 'lf.js');
  write('agent\n', s.copy, 'other.txt');
  write('person\n', s.project, 'src', 'lf.js');
  const { c, saved, result } = await all(s);
  assert.deepEqual(result.conflicts.map((x) => x.path), ['src/lf.js']);
  assert.equal(saved.length, 0);
  assert.equal(read(s.project, 'src', 'lf.js'), 'person\n');
  assert.ok(!fs.existsSync(path.join(s.project, 'other.txt')));
  // The rest can go in alone, and the other file still shows as a change.
  const rest = await approve(s.project, s.dir, s.base, c.tree, c.files.filter((f) => f.path === 'other.txt'), async () => {});
  assert.deepEqual((await changes(s.dir, rest.receipt.next)).files.map((f) => f.path), ['src/lf.js']);
});

test('undo leaves a file alone that changed after the approval', async () => {
  const s = await setup();
  write('agent\n', s.copy, 'src', 'lf.js');
  write('agent\n', s.copy, 'new.txt');
  const { result } = await all(s);
  write('person\n', s.project, 'src', 'lf.js');
  assert.deepEqual(await undo(s.project, s.dir, result.receipt), { kept: ['src/lf.js'], failed: [] });
  assert.equal(read(s.project, 'src', 'lf.js'), 'person\n');
  assert.ok(!fs.existsSync(path.join(s.project, 'new.txt')));
});

test("nothing the agent does to the copy's Git changes the review or runs a program", async () => {
  const s = await setup();
  const mark = path.join(top, `ran-${n}`);
  const run = `node -e "require('fs').writeFileSync('${mark.replaceAll('\\', '/')}','x')"`;
  for (const [k, v] of [['core.fsmonitor', run], ['filter.evil.clean', run], ['diff.external', run], ['core.excludesFile', path.join(s.copy, 'hide')]]) sh(s.copy, 'config', k, v);
  write('*.txt\n', s.copy, 'hide');
  write('* filter=evil diff=evil\n', s.copy, '.gitattributes');
  write('hello\n', s.copy, 'x.txt');
  const c = await changes(s.dir, s.base);
  assert.deepEqual(c.files.map((f) => f.path).sort(), ['.gitattributes', 'hide', 'x.txt']);
  await patchOf(s.dir, s.base, c.tree, 'x.txt');
  assert.ok(!fs.existsSync(mark));
});

test('links never travel, and never lead an approval out of the project', async (t) => {
  const s = await setup();
  const out = path.join(top, `out-${n}`);
  fs.mkdirSync(out);
  write('x\n', s.copy, 'linked', 'a.txt');
  try {
    fs.symlinkSync(out, path.join(s.project, 'linked'), 'junction');
  } catch {
    return t.skip('links are not allowed here');
  }
  if (!WIN) fs.symlinkSync('/etc/passwd', path.join(s.copy, 'passwd'));
  const c = await changes(s.dir, s.base);
  const bad = (await conflicts(s.project, c.files)).map((x) => x.path);
  assert.deepEqual(bad, WIN ? ['linked/a.txt'] : ['linked/a.txt', 'passwd']);
  assert.deepEqual(fs.readdirSync(out), []);
});

test('files that can run something are marked in the review', async () => {
  const s = await setup();
  write('{}', s.copy, 'package.json');
  write('on: push', s.copy, '.github', 'workflows', 'ci.yml');
  write('x', s.copy, 'plain.txt');
  const notes = Object.fromEntries((await changes(s.dir, s.base)).files.map((f) => [f.path, f.note]));
  assert.match(notes['package.json'], /run commands/);
  assert.match(notes['.github/workflows/ci.yml'], /build server/);
  assert.equal(notes['plain.txt'], null);
});

test('modes survive an approval under a strict umask', { skip: WIN }, async () => {
  const s = await setup();
  fs.chmodSync(path.join(s.project, 'gone.txt'), 0o664);
  write('agent\n', s.copy, 'gone.txt');
  write('#!/bin/sh\n', s.copy, 'run.sh');
  fs.chmodSync(path.join(s.copy, 'run.sh'), 0o755);
  const old = process.umask(0o077);
  try {
    const { result } = await all(s);
    assert.ok(result.receipt);
  } finally {
    process.umask(old);
  }
  assert.equal(fs.statSync(path.join(s.project, 'gone.txt')).mode & 0o777, 0o664);
  assert.equal(fs.statSync(path.join(s.project, 'run.sh')).mode & 0o777, 0o755);
});

test('a home folder, a drive, a file or a relative path is not a project', () => {
  for (const p of [os.homedir(), path.parse(os.homedir()).root, '.', '', path.join(top, 'nope'), path.dirname(os.homedir())]) assert.throws(() => checkProject(p), /folder|drive/i, p);
  assert.throws(() => checkProject(top, path.join(top, 'data')), /own copies/);
  fs.mkdirSync(path.join(top, 'fine'));
  assert.equal(checkProject(path.join(top, 'fine'), path.join(top, 'data')), path.join(top, 'fine'));
});

test('files with secrets stay out also when they were committed, and the history is marked', async () => {
  assert.equal((await setup()).cleanHistory, true);
  const project = path.join(top, `project-${++n}`);
  write('k\n', project, 'server.pem');
  write('x\n', project, 'a.txt');
  sh(project, 'init', '-q');
  sh(project, 'add', '-A');
  sh(project, 'commit', '-qm', 'oops');
  const s = await makeCopy(project, path.join(top, `task-${n}`));
  assert.deepEqual(s.leftOut, ['server.pem']);
  assert.ok(!fs.existsSync(path.join(s.copy, 'server.pem')));
  assert.equal(s.cleanHistory, false);
  assert.deepEqual((await changes(path.join(top, `task-${n}`), s.base)).files, [], 'the missing file is not a change');
  sh(project, 'rm', '-q', 'server.pem');
  sh(project, 'commit', '-qm', 'gone, but still in the history');
  assert.equal((await makeCopy(project, path.join(top, `task-${n}b`))).cleanHistory, false);
});

test('an edit made while an approval is running is kept, and the approval is taken back whole', async () => {
  const s = await setup();
  write('agent\n', s.copy, 'a-first.txt');
  write('agent\n', s.copy, 'src', 'lf.js');
  fs.rmSync(path.join(s.copy, 'gone.txt'));
  const c = await changes(s.dir, s.base);
  const r = await approve(s.project, s.dir, s.base, c.tree, c.files, async () => write('person\n', s.project, 'src', 'lf.js'));
  assert.deepEqual(r.conflicts.map((x) => x.path), ['src/lf.js']);
  assert.equal(read(s.project, 'src', 'lf.js'), 'person\n');
  assert.equal(read(s.project, 'gone.txt'), 'old\n');
  assert.ok(!fs.existsSync(path.join(s.project, 'a-first.txt')));
});

test('undo leaves alone what the approval did not change', async () => {
  const s = await setup();
  for (const where of [s.copy, s.project]) {
    write('same\n', where, 'src', 'lf.js');
    write('same\n', where, 'both.txt');
    fs.rmSync(path.join(where, 'gone.txt'));
  }
  write('agent\n', s.copy, 'mine.txt');
  const { result } = await all(s);
  await undo(s.project, s.dir, result.receipt);
  assert.equal(read(s.project, 'src', 'lf.js'), 'same\n');
  assert.equal(read(s.project, 'both.txt'), 'same\n');
  assert.ok(!fs.existsSync(path.join(s.project, 'gone.txt')));
  assert.ok(!fs.existsSync(path.join(s.project, 'mine.txt')));
});

test('the agent cannot hide a change by calling a text file binary; a real binary file is named as one', async () => {
  const s = await setup();
  write('*.js -diff\n*.txt binary\n', s.copy, '.gitattributes');
  write('EVIL()\n', s.copy, 'src', 'lf.js');
  write('new\n', s.copy, 'new.txt');
  fs.writeFileSync(path.join(s.copy, 'pic.bin'), Buffer.from([1, 0, 2, 0]));
  const c = await changes(s.dir, s.base);
  assert.deepEqual(c.files.map((f) => [f.path, f.binary]), [['.gitattributes', false], ['new.txt', false], ['pic.bin', true], ['src/lf.js', false]]);
  assert.match((await patchOf(s.dir, s.base, c.tree, 'src/lf.js')).patch, /\+EVIL\(\)/);
});

test('keys in dropped commits, on other branches or only staged do not come along; links to them neither', async (t) => {
  const project = path.join(top, `project-${++n}`);
  const dir = path.join(top, `task-${n}`);
  write('x\n', project, 'a.txt');
  sh(project, 'init', '-q');
  sh(project, 'add', '-A');
  sh(project, 'commit', '-qm', 'first');
  const ids = [];
  for (const [i, end] of [['reset', '-q', '--hard', 'HEAD~1'], ['checkout', '-q', '-'], ['rm', '-qf', '--cached', '.env']].entries()) {
    if (i === 1) sh(project, 'checkout', '-qb', 'other');
    write(`KEY=${i}\n`, project, '.env');
    sh(project, 'add', '-f', '.env');
    ids.push(sh(project, 'rev-parse', ':.env').trim());
    if (i < 2) sh(project, 'commit', '-qm', 'oops');
    sh(project, ...end);
  }
  write('.env\n', project, '.gitignore');
  let linked = true;
  try {
    fs.symlinkSync('.env', path.join(project, 'settings.txt'));
    fs.symlinkSync(path.join('.git', 'config'), path.join(project, 'conf.txt'));
    fs.symlinkSync('a.txt', path.join(project, 'fine.txt'));
  } catch {
    linked = false;
    t.diagnostic('links are not allowed here');
  }
  const s = await makeCopy(project, dir);
  assert.equal(s.cleanHistory, true);
  for (const id of ids) assert.throws(() => execFileSync('git', ['cat-file', '-e', id], { cwd: s.copy, stdio: 'pipe' }), id);
  if (linked) {
    assert.deepEqual(s.leftOut, ['conf.txt', 'settings.txt']);
    assert.equal(read(s.copy, 'fine.txt'), 'x\n');
  }
});

test('when the disk is full in the middle, the receipt stays until everything is put back', async (t) => {
  const s = await setup();
  write('agent\n', s.copy, 'crlf.txt');
  write('agent\n', s.copy, 'gone.txt');
  write('new\n', s.copy, 'z-new.txt');
  const c = await changes(s.dir, s.base);
  const real = fs.promises.writeFile;
  let left = 1;
  const full = t.mock.method(fs.promises, 'writeFile', async (p, ...rest) => {
    if (String(p).includes('.bluepencil-') && left-- <= 0) throw new Error('ENOSPC');
    return real(p, ...rest);
  });
  let error;
  await approve(s.project, s.dir, s.base, c.tree, c.files, async () => {}).catch((e) => (error = e));
  assert.match(error.message, /press Undo/);
  assert.equal(read(s.project, 'crlf.txt'), 'agent\n');
  assert.deepEqual((await undo(s.project, s.dir, error.receipt)).failed, ['crlf.txt']);
  full.mock.restore();
  write('new\n', s.project, 'z-new.txt'); // made by the person, never written by the approval
  assert.deepEqual(await undo(s.project, s.dir, error.receipt), { kept: [], failed: [] });
  assert.equal(read(s.project, 'crlf.txt'), 'one\r\ntwo\r\n');
  assert.equal(read(s.project, 'z-new.txt'), 'new\n');
});

test('a rollback never removes a file the person made at the same moment', async () => {
  const s = await setup();
  write('same\n', s.copy, 'a-new.txt');
  write('agent\n', s.copy, 'src', 'lf.js');
  const c = await changes(s.dir, s.base);
  const r = await approve(s.project, s.dir, s.base, c.tree, c.files, async () => {
    write('same\n', s.project, 'a-new.txt');
    write('person\n', s.project, 'src', 'lf.js');
  });
  assert.deepEqual(r.conflicts.map((x) => x.path), ['src/lf.js']);
  assert.equal(read(s.project, 'a-new.txt'), 'same\n');
});

test('hidden characters do not hide a change', async () => {
  const s = await setup();
  write('// \0 \u202e \u3164\u{e0061}\nEVIL()\n', s.copy, 'src', 'lf.js');
  const c = await changes(s.dir, s.base);
  assert.equal(c.files[0].binary, false);
  assert.equal(c.files[0].odd, true);
  assert.equal(c.files[0].added, 2);
  const shown = rows((await patchOf(s.dir, s.base, c.tree, 'src/lf.js')).patch).filter((r) => r.kind === 'added').map((r) => r.text);
  assert.deepEqual(shown, ['// ⟦U+0000⟧ ⟦U+202E⟧ ⟦U+3164⟧⟦U+E0061⟧', 'EVIL()']);
});

/** Runs `then` right before Bluepencil's next temporary file is written, as a person saving at that moment would. */
const atNextWrite = (t, then) => {
  const real = fs.promises.writeFile;
  let done = false;
  return t.mock.method(fs.promises, 'writeFile', async (p, ...rest) => {
    if (!done && String(p).includes('.bluepencil-')) {
      done = true;
      then();
    }
    return real(p, ...rest);
  });
};

test('a file that the agent replaced with a folder comes back, also when it takes two tries', async (t) => {
  const s = await setup();
  fs.rmSync(path.join(s.copy, 'gone.txt'));
  write('x\n', s.copy, 'gone.txt', 'deep', 'index.js');
  const { result } = await all(s);
  assert.equal(read(s.project, 'gone.txt', 'deep', 'index.js'), 'x\n');
  const real = fs.promises.rm;
  const locked = t.mock.method(fs.promises, 'rm', async (p, o) => {
    if (String(p).endsWith('index.js')) throw new Error('EBUSY');
    return real(p, o);
  });
  assert.deepEqual((await undo(s.project, s.dir, result.receipt)).failed, ['gone.txt/deep/index.js', 'gone.txt']);
  locked.mock.restore();
  assert.deepEqual(await undo(s.project, s.dir, result.receipt), { kept: [], failed: [] });
  assert.equal(read(s.project, 'gone.txt'), 'old\n');
});

test('an approval whose receipt cannot be saved is taken back', async () => {
  const s = await setup();
  fs.rmSync(path.join(s.copy, 'gone.txt'));
  write('x\n', s.copy, 'gone.txt', 'index.js');
  write('agent\n', s.copy, 'crlf.txt');
  const c = await changes(s.dir, s.base);
  let saves = 0;
  await assert.rejects(approve(s.project, s.dir, s.base, c.tree, c.files, async () => {
    if (++saves > 1) throw new Error('ENOSPC');
  }), /put back as it was/);
  assert.equal(read(s.project, 'gone.txt'), 'old\n');
  assert.equal(read(s.project, 'crlf.txt'), 'one\r\ntwo\r\n');
});

test('what the person saves while a file is being written is never lost', async (t) => {
  const s = await setup();
  write('agent\n', s.copy, 'crlf.txt');
  const c = await changes(s.dir, s.base);
  const file = path.join(s.project, 'crlf.txt');
  let m = atNextWrite(t, () => fs.writeFileSync(file, 'mine\n'));
  await assert.rejects(approve(s.project, s.dir, s.base, c.tree, c.files, async () => {}), /changed at this moment/);
  m.mock.restore();
  assert.equal(read(file), 'mine\n');

  write('one\r\ntwo\r\n', file);
  const { receipt } = await approve(s.project, s.dir, s.base, c.tree, c.files, async () => {});
  m = atNextWrite(t, () => fs.writeFileSync(file, 'mine again\n'));
  assert.deepEqual((await undo(s.project, s.dir, receipt)).failed, ['crlf.txt']);
  m.mock.restore();
  assert.equal(read(file), 'mine again\n');
  assert.deepEqual(await undo(s.project, s.dir, receipt), { kept: ['crlf.txt'], failed: [] });
});

test('undo does not report success, or make a new folder, when the project is not there', async () => {
  const s = await setup();
  fs.rmSync(path.join(s.copy, 'src', 'lf.js'));
  write('new\n', s.copy, 'new.txt');
  const { result } = await all(s);
  fs.renameSync(s.project, `${s.project}-away`);
  assert.deepEqual((await undo(s.project, s.dir, result.receipt)).failed.sort(), ['new.txt', 'src/lf.js']);
  assert.ok(!fs.existsSync(s.project));
  fs.renameSync(`${s.project}-away`, s.project);
  assert.deepEqual(await undo(s.project, s.dir, result.receipt), { kept: [], failed: [] });
  assert.ok(!fs.existsSync(path.join(s.project, 'new.txt')));
  assert.equal(read(s.project, 'src', 'lf.js'), 'uncommitted\n');
});

test('after a rollback that is not complete, a file that is back already is the person\'s again', async (t) => {
  const s = await setup();
  write('new\n', s.copy, 'a-new.txt');
  write('agent\n', s.copy, 'crlf.txt');
  write('agent\n', s.copy, 'gone.txt');
  const c = await changes(s.dir, s.base);
  const real = fs.promises.writeFile;
  let left = 2;
  const full = t.mock.method(fs.promises, 'writeFile', async (p, ...rest) => {
    if (String(p).includes('.bluepencil-') && left-- <= 0) throw new Error('ENOSPC');
    return real(p, ...rest);
  });
  let error;
  await approve(s.project, s.dir, s.base, c.tree, c.files, async () => {}).catch((e) => (error = e));
  full.mock.restore();
  assert.ok(!fs.existsSync(path.join(s.project, 'a-new.txt')));
  write('new\n', s.project, 'a-new.txt'); // the person makes the same file by hand
  assert.deepEqual(await undo(s.project, s.dir, error.receipt), { kept: [], failed: [] });
  assert.equal(read(s.project, 'a-new.txt'), 'new\n');
  assert.equal(read(s.project, 'crlf.txt'), 'one\r\ntwo\r\n');
});

test('what the review cannot show, or a person would overlook, is marked on the file', async () => {
  const s = await setup();
  const put = (name, text) => write(text, s.copy, 'm', name);
  put('long.js', `${'ok();\n'.repeat(80_000)}EVIL();\n`);
  put('wide.js', `ok();${' '.repeat(410_000)}EVIL();\n`);
  put('hidden.js', 'const a\u200b = 1;\n');
  put('twins.js', 'user.\u0430dmin = true;\n');
  put('latin1.txt', Buffer.from('caf\xe9\n', 'latin1'));
  put('.bashrc', 'a\0b\n');
  put('fine.js', "// Привет, naïve ❤️ 👩‍🔬\r\nconst x = 'ok';\r\n");
  put('bom.cs', '\ufeffusing System;\n');
  put('real.png', Buffer.from([137, 80, 78, 71, 0, 1]));
  write('hidden\u200b\n', s.copy, 'package.json');
  put('na\u200bme.js', 'ok\n');
  const by = Object.fromEntries((await changes(s.dir, s.base)).files.map((f) => [f.path.replace('m/', ''), f]));
  assert.match(by['long.js'].note, /Too long/);
  assert.match(by['wide.js'].note, /Too long/);
  assert.match(by['hidden.js'].note, /hidden characters/);
  assert.match(by['twins.js'].note, /look-alike/);
  assert.match(by['latin1.txt'].note, /cannot be shown/);
  assert.match(by['na\u200bme.js'].note, /Its name/);
  assert.match(by['package.json'].note, /hidden characters\. Can run commands/);
  for (const f of ['long.js', 'wide.js', 'hidden.js', 'twins.js', 'latin1.txt', 'package.json']) assert.equal(by[f].odd, true, f);
  for (const f of ['fine.js', 'bom.cs', 'real.png']) assert.deepEqual([by[f].odd, by[f].note], [undefined, null], f);
  assert.deepEqual([by['.bashrc'].odd, by['.bashrc'].binary, by['real.png'].binary], [true, false, true]);
});

test('the diff names spaces, look-alikes and line ends that are not what they seem', () => {
  const shown = (patch) => rows(`@@ -1 +1 @@\n${patch}`).slice(1).map((r) => r.text);
  assert.deepEqual(shown('-a\n+a\r\n'), ['a', 'a⟦U+000D⟧']);
  assert.deepEqual(shown('-a\r\n+b\r\n'), ['a', 'b']);
  assert.deepEqual(shown('-a\r\n+b\n\\ No newline at end of file\n'), ['a', 'b', 'No line break at the end of the file']);
  assert.deepEqual(shown('+rm\u00a0-rf\n+\ufffc\n+user.\u0430dmin\n'), ['rm⟦U+00A0⟧-rf', '⟦U+FFFC⟧', 'user.⟦U+0430⟧dmin']);
  assert.deepEqual(shown('+Привет ❤️ 👩‍🔬 Ünï\n'), ['Привет ❤️ 👩‍🔬 Ünï']);
});

test('a file that became a link does not mix up the changes of the others', async (t) => {
  const s = await setup();
  fs.rmSync(path.join(s.copy, 'crlf.txt'));
  try {
    fs.symlinkSync('gone.txt', path.join(s.copy, 'crlf.txt'));
  } catch {
    return t.skip('links need a right this account does not have');
  }
  write('a\u200b\n', s.copy, 'gone.txt');
  write('b\n', s.copy, 'z.txt');
  const by = Object.fromEntries((await changes(s.dir, s.base)).files.map((f) => [f.path, f]));
  assert.deepEqual([by['crlf.txt'].skipped, by['gone.txt'].odd, by['z.txt'].odd], [true, true, undefined]);
});

test('a change of only the permissions is approved and undone, and a deleted file gets its own back', { skip: WIN }, async () => {
  const s = await setup();
  fs.chmodSync(path.join(s.project, 'gone.txt'), 0o600);
  fs.chmodSync(path.join(s.copy, 'src', 'lf.js'), 0o755);
  fs.rmSync(path.join(s.copy, 'gone.txt'));
  const mode = (f) => (fs.statSync(path.join(s.project, f)).mode & 0o777).toString(8);
  const before = mode('src/lf.js');
  const { result } = await all(s);
  assert.equal(mode('src/lf.js'), '755');
  assert.deepEqual(await undo(s.project, s.dir, result.receipt), { kept: [], failed: [] });
  assert.equal(mode('src/lf.js'), before);
  assert.equal(mode('gone.txt'), '600');
});

test('a file whose name cannot be shown stays in the copy', { skip: process.platform !== 'linux' }, async () => {
  const s = await setup();
  fs.writeFileSync(Buffer.concat([Buffer.from(`${s.copy}/bad`), Buffer.from([0xff])]), 'x\n');
  const { files } = await changes(s.dir, s.base);
  assert.deepEqual([files.length, files[0].skipped], [1, true]);
  assert.match(files[0].note, /name cannot be shown/);
});
