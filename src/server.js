// The local web server: only this computer, only the browser that opened the start link.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskError } from './tasks.js';
import { WorkspaceError } from './workspace.js';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const FILES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/diff.js': ['diff.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/icon.svg': ['icon.svg', 'image/svg+xml'] };
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};
const same = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** `start()` resolves to the port; `link()` makes a fresh start link that works once, for ten minutes. */
export function createServer({ tasks, startFolder = '', demo = false }) {
  const sessions = new Map(); // cookie → key
  const links = new Map();
  let port = 0;
  const cookieName = () => `bluepencil_${port}`;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      const known = e instanceof TaskError || e instanceof WorkspaceError;
      if (!known) console.error(e);
      if (!res.headersSent) json(res, known ? 409 : 500, { error: known ? e.message : 'Something went wrong. The terminal shows the details.' });
      else res.end();
    });
  });
  const json = (res, code, body) => res.writeHead(code, { ...HEADERS, 'content-type': 'application/json' }).end(JSON.stringify(body));

  async function handle(req, res) {
    // Another web page can send requests here, or point its own name at this computer: both fail on these checks.
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return json(res, 403, { error: 'Unknown address.' });
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/start') {
      const code = url.searchParams.get('code') ?? '';
      const until = links.get(code);
      links.delete(code);
      if (!until || until < Date.now()) return res.writeHead(403, { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' }).end('This link was used already or is too old. Press Enter in the terminal where Bluepencil runs to get a new one.');
      const id = crypto.randomBytes(32).toString('base64url');
      // Browsers send cookies to every port of this computer, so another local program could collect one. The key goes
      // to the page only (what follows # is never sent), and the page adds it to each request.
      const key = crypto.randomBytes(32).toString('base64url');
      sessions.set(id, key);
      return res.writeHead(303, { ...HEADERS, location: `/#key=${key}`, 'set-cookie': `${cookieName()}=${id}; HttpOnly; SameSite=Strict; Path=/` }).end();
    }
    const cookie = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${cookieName()}=`))?.slice(cookieName().length + 1);
    const key = [...sessions].find(([id]) => same(cookie, id))?.[1];
    if (!key) return res.writeHead(401, { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' }).end('Open Bluepencil with the link from the terminal where it runs. Press Enter there to get a new one.');

    if (req.method === 'GET' && Object.hasOwn(FILES, url.pathname)) {
      const [name, type] = FILES[url.pathname];
      return res.writeHead(200, { ...HEADERS, 'content-type': `${type}; charset=utf-8` }).end(await fs.promises.readFile(path.join(WEB, name)));
    }
    if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Not found.' });
    const [, , what, id, action] = url.pathname.split('/');
    // Another page can set neither this header nor know the key. An event stream cannot have headers.
    const given = what === 'events' && req.method === 'GET' ? url.searchParams.get('key') : req.headers['x-bluepencil'];
    if (!same(given, key)) return json(res, 403, { error: 'Open Bluepencil again with the link from the terminal. Press Enter there to get a new one.' });

    if (req.method === 'GET') {
      if (what === 'events') return events(req, res);
      if (what === 'state') return json(res, 200, { tasks: tasks.list(), startFolder, demo });
      if (what === 'folders') return json(res, 200, { folders: await folders(url.searchParams.get('path') ?? '') });
      if (what === 'tasks' && action === 'log') return json(res, 200, { entries: await tasks.history(id) });
      if (what === 'tasks' && action === 'patch') return json(res, 200, await tasks.patch(id, url.searchParams.get('path')));
      if (what === 'tasks' && action === 'conflicts') return json(res, 200, { conflicts: await tasks.conflicts(id) });
      return json(res, 404, { error: 'Not found.' });
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'Not allowed.' });
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, { error: 'Not allowed.' });
    const body = await read(req);
    if (what !== 'tasks') return json(res, 404, { error: 'Not found.' });
    if (!id) return json(res, 200, { task: tasks.create(body) });
    if (action === 'reply') return json(res, 200, { task: tasks.reply(id, body.text) });
    if (action === 'answer') return json(res, 200, { ok: tasks.answer(id, body.card, body.answer) ?? true });
    if (action === 'stop') return json(res, 200, { ok: tasks.stop(id) ?? true });
    if (action === 'approve') return json(res, 200, await tasks.approve(id, body));
    if (action === 'undo') return json(res, 200, await tasks.undo(id));
    if (action === 'remove') return json(res, 200, { ok: (await tasks.remove(id)) ?? true });
    return json(res, 404, { error: 'Not found.' });
  }

  function events(req, res) {
    res.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    const on = { task: (t) => send('task', t), entry: (id, e) => send('entry', { id, entry: e }), gone: (id) => send('gone', { id }) };
    for (const [k, f] of Object.entries(on)) tasks.on(k, f);
    send('hello', {});
    const beat = setInterval(() => res.write(': \n\n'), 25_000);
    req.on('close', () => {
      clearInterval(beat);
      for (const [k, f] of Object.entries(on)) tasks.off(k, f);
    });
  }

  tasks.setMaxListeners(100);
  return {
    server,
    link() {
      const code = crypto.randomBytes(24).toString('base64url');
      links.set(code, Date.now() + 10 * 60_000);
      return `http://127.0.0.1:${port}/start?code=${code}`;
    },
    start: (wanted) => new Promise((resolve, reject) => {
      const listen = (p, tries) => {
        server.once('error', (e) => (e.code === 'EADDRINUSE' && tries > 0 ? listen(p + 1, tries - 1) : reject(e)));
        server.listen(p, '127.0.0.1', () => {
          server.removeAllListeners('error');
          port = server.address().port;
          resolve(port);
        });
      };
      listen(wanted, wanted ? 20 : 0);
    }),
  };
}

function read(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > 1_000_000) {
        reject(new TaskError('That message is too long.'));
        req.destroy();
      } else parts.push(d);
    });
    req.on('error', reject);
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
        if (typeof body !== 'object' || !body) throw new Error();
        resolve(body);
      } catch {
        reject(new TaskError('That request could not be read.'));
      }
    });
  });
}

/** Folder suggestions while typing a path: the folders that start with what is typed. */
async function folders(typed) {
  if (!path.isAbsolute(typed)) return [];
  const whole = /[\\/]$/.test(typed);
  const dir = whole ? typed : path.dirname(typed);
  const start = whole ? '' : path.basename(typed).toLowerCase();
  const found = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  return found.filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name.toLowerCase().startsWith(start)).slice(0, 30).map((d) => path.join(dir, d.name));
}
