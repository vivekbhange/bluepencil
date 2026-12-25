// The whole way through, over HTTP, with the scripted agent: ask, answer, review, approve, undo.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { SAMPLE, run } from '../src/engine-demo.js';
import { cleanEnv } from '../src/engine-claude.js';
import { createServer } from '../src/server.js';
import { Tasks } from '../src/tasks.js';
import { rows } from '../web/diff.js';

const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-app-')));
const project = path.join(top, 'project');
const dataDir = path.join(top, 'data');
for (const [name, text] of Object.entries(SAMPLE)) {
  fs.mkdirSync(path.dirname(path.join(project, name)), { recursive: true });
  fs.writeFileSync(path.join(project, name), text);
}
const engine = (o) => run({ ...o, speed: 0 });
const tasks = new Tasks({ dataDir, engine });
const app = createServer({ tasks, startFolder: project });
const port = await app.start(0);
const base = `http://127.0.0.1:${port}`;
after(async () => {
  app.server.closeAllConnections();
  app.server.close();
  await tasks.close();
  fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 });
});

const start = await fetch(app.link(), { redirect: 'manual' });
const cookie = start.headers.get('set-cookie').split(';')[0];
const key = start.headers.get('location').split('#key=')[1];
const get = async (p) => (await fetch(`${base}/api/${p}`, { headers: { cookie, 'x-bluepencil': key } })).json();
const post = async (p, body = {}, headers = {}) => {
  const r = await fetch(`${base}/api/${p}`, { method: 'POST', headers: { cookie, 'x-bluepencil': key, ...headers }, body: JSON.stringify(body) });
  return { code: r.status, ...(await r.json()) };
};
async function until(id, test) {
  for (let i = 0; i < 400; i++) {
    const t = (await get('state')).tasks.find((x) => x.id === id);
    if (test(t)) return t;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`waited too long: ${JSON.stringify(tasks.get(id), null, 1).slice(0, 800)}`);
}
const card = (id, kind) => until(id, (t) => t.cards[0]?.kind === kind).then((t) => t.cards[0]);
const read = (...p) => fs.readFileSync(path.join(project, ...p), 'utf8');

test('only the browser with the start link gets in', async () => {
  assert.match(start.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await fetch(`${base}/api/state`)).status, 401);
  assert.equal((await fetch(base)).status, 401);
  const link = app.link();
  assert.equal((await fetch(link, { redirect: 'manual' })).status, 303);
  assert.equal((await fetch(link, { redirect: 'manual' })).status, 403, 'a link works once');
  for (const wrong of ['', '1', `${key}x`]) assert.equal((await post('tasks', {}, { 'x-bluepencil': wrong })).code, 403);
  assert.equal((await fetch(`${base}/api/events`, { headers: { cookie } })).status, 403, 'the cookie alone is not enough');
  assert.equal((await post('tasks', {}, { origin: 'http://evil.example' })).code, 403);
  const rebound = await new Promise((resolve) => http.get({ port, host: '127.0.0.1', path: '/api/state', headers: { host: 'evil.example', cookie, 'x-bluepencil': key } }, (r) => resolve(r.statusCode)));
  assert.equal(rebound, 403);
  const page = await fetch(base, { headers: { cookie } });
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal((await fetch(`${base}/..%2fpackage.json`, { headers: { cookie } })).status, 404);
});

test('a task from the first message to the approval and back', async () => {
  const before = read('src', 'split.js');
  const { task } = await post('tasks', { project, prompt: 'Fix the split', budget: '' });
  const q = await card(task.id, 'question');
  assert.equal(q.questions[0].options.length, 2);
  await post(`tasks/${task.id}/answer`, { card: q.id, answer: { answers: { [q.questions[0].question]: 'Round up for everyone' } } });
  const p = await card(task.id, 'permission');
  assert.equal(p.text, 'npm test');
  assert.equal(p.grant, 'Allow “npm test” for this task');
  assert.equal((await post(`tasks/${task.id}/approve`, { paths: ['src/split.js'] })).code, 409, 'not while the agent works');
  await post(`tasks/${task.id}/answer`, { card: p.id, answer: { choice: 'no', note: 'I will test it' } });

  const t = await until(task.id, (x) => x.status === 'review');
  assert.deepEqual(t.files.map((f) => f.path), ['src/split.js', 'src/split.test.js']);
  assert.deepEqual(t.leftOut, ['.env']);
  assert.equal(read('src', 'split.js'), before, 'the project is untouched');
  assert.ok(!fs.existsSync(path.join(dataDir, 'tasks', 'shortcut.txt')));
  const { entries } = await get(`tasks/${task.id}/log`);
  assert.deepEqual(entries.filter((e) => e.mark && e.mark !== 'ran').map((e) => e.mark), ['blocked', 'refused']);
  assert.ok(rows((await get(`tasks/${task.id}/patch?path=src/split.js`)).patch).some((r) => r.kind === 'added' && /RangeError/.test(r.text)));

  assert.match((await post(`tasks/${task.id}/approve`, { paths: ['src/split.js'], tree: 'old' })).error, /different now/);
  assert.equal((await post(`tasks/${task.id}/approve`, { paths: t.files.map((f) => f.path), tree: t.tree })).code, 200);
  assert.match(read('src', 'split.js'), /RangeError/);
  assert.equal((await until(task.id, (x) => x.status === 'approved')).files.length, 0);

  await post(`tasks/${task.id}/undo`);
  assert.equal(read('src', 'split.js'), before);
  assert.equal((await until(task.id, (x) => x.status === 'review')).files.length, 2);

  await post(`tasks/${task.id}/reply`, { text: 'Also note it in the README' });
  assert.equal((await until(task.id, (x) => x.status === 'review' && x.files.length === 3)).files.length, 3);

  // Everything is still there after a restart.
  const again = new Tasks({ dataDir, engine }).get(task.id);
  assert.equal(again.files.length, 3);
  await post(`tasks/${task.id}/remove`);
  assert.ok(!fs.existsSync(path.join(dataDir, 'tasks', task.id)));
});

test('stop ends a waiting question, and closing while working is said after the restart', async () => {
  const { task } = await post('tasks', { project, prompt: 'Fix the split' });
  await card(task.id, 'question');
  assert.match(new Tasks({ dataDir: dataDir, engine }).get(task.id).problem, /was closed/);
  await post(`tasks/${task.id}/stop`);
  const t = await until(task.id, (x) => x.status === 'done');
  assert.deepEqual(t.cards, []);
});

test('two approvals are undone one after the other', async () => {
  const { task } = await post('tasks', { project, prompt: 'Fix the split' });
  const q = await card(task.id, 'question');
  await post(`tasks/${task.id}/answer`, { card: q.id, answer: { answers: { x: 'y' } } });
  const p = await card(task.id, 'permission');
  await post(`tasks/${task.id}/answer`, { card: p.id, answer: { choice: 'once' } });
  const before = [read('src', 'split.js'), read('src', 'split.test.js')];
  for (const f of ['src/split.js', 'src/split.test.js']) {
    const t = await until(task.id, (x) => !['copying', 'working'].includes(x.status) && x.files?.some((y) => y.path === f));
    assert.equal((await post(`tasks/${task.id}/approve`, { paths: [f], tree: t.tree })).code, 200);
  }
  await post(`tasks/${task.id}/undo`);
  assert.notEqual(read('src', 'split.js'), before[0]);
  assert.equal(read('src', 'split.test.js'), before[1]);
  await post(`tasks/${task.id}/undo`);
  assert.equal(read('src', 'split.js'), before[0]);
  assert.match((await post(`tasks/${task.id}/undo`)).error, /nothing to undo/);
});

test('what cannot work is said right away', async () => {
  assert.match((await post('tasks', { project, prompt: ' ' })).error, /Write what/);
  assert.match((await post('tasks', { project: path.join(top, 'nope'), prompt: 'x' })).error, /no folder/);
  assert.match((await post('tasks', { project, prompt: 'x', budget: 'lots' })).error, /number/);
  assert.match((await post('tasks/none/stop')).error, /does not exist/);
  assert.match((await post('tasks/__proto__/stop')).error, /does not exist/);
});

test("the agent does not get this computer's other keys", () => {
  const env = cleanEnv({ PATH: 'p', GITHUB_TOKEN: 'x', AWS_SECRET_ACCESS_KEY: 'x', OPENAI_API_KEY: 'x', DATABASE_URL: 'x', ANTHROPIC_API_KEY: 'a', GIT_DIR: 'x', CLAUDECODE: '1', Path: 'p' });
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', 'PATH', 'Path']);
});
