#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const HELP = `Bluepencil: AI agents work on a copy, you approve what goes into your project.

  bluepencil [folder]      start, with this project chosen (default: the folder you are in)
  bluepencil --demo        try it with a sample project and a scripted agent: no account, no cost

  --port <number>          default 4747
  --model <name>           the Claude model to use (default: Claude Code's own)
  --no-open                do not open the browser
  --help, --version`;

let args;
try {
  args = parseArgs({ allowPositionals: true, options: { demo: { type: 'boolean' }, port: { type: 'string' }, model: { type: 'string' }, 'no-open': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' } } });
} catch (e) {
  console.error(`${e.message}\n\n${HELP}`);
  process.exit(2);
}
const { values, positionals } = args;
if (values.help) {
  console.log(HELP);
  process.exit(0);
}
if (values.version) {
  console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  process.exit(0);
}
const port = Number(values.port ?? 4747);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('--port has to be a number between 0 and 65535.');
  process.exit(2);
}
try {
  execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
} catch {
  console.error('Bluepencil needs Git. Get it from https://git-scm.com and start Bluepencil again.');
  process.exit(1);
}

const { Tasks } = await import('../src/tasks.js');
const { createServer } = await import('../src/server.js');

function dataFolder() {
  if (process.env.BLUEPENCIL_DATA) return path.resolve(process.env.BLUEPENCIL_DATA);
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'bluepencil');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'bluepencil');
  return path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share'), 'bluepencil');
}

let dataDir = dataFolder();
let startFolder = path.resolve(positionals[0] ?? process.cwd());
let engine;
let demoDir;
if (values.demo) {
  const demo = await import('../src/engine-demo.js');
  demoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluepencil-demo-'));
  startFolder = path.join(demoDir, 'tip-calculator');
  dataDir = path.join(demoDir, 'data');
  for (const [name, text] of Object.entries(demo.SAMPLE)) {
    fs.mkdirSync(path.dirname(path.join(startFolder, name)), { recursive: true });
    fs.writeFileSync(path.join(startFolder, name), text);
  }
  engine = demo.run;
} else {
  const claude = await import('../src/engine-claude.js');
  engine = (o) => claude.run({ ...o, model: values.model });
}

const tasks = new Tasks({ dataDir, engine });
const app = createServer({ tasks, startFolder, demo: Boolean(values.demo) });
try {
  await app.start(port);
} catch (e) {
  console.error(`Bluepencil could not start: ${e.message}`);
  process.exit(1);
}

function open(url) {
  const [cmd, a] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, a, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
}
const show = () => {
  const url = app.link();
  console.log(`\nBluepencil is running. Open this link once:\n\n  ${url}\n\nPress Enter for a new link, Ctrl+C to stop.`);
  return url;
};
const first = show();
if (values.demo) console.log(`\nDemo project: ${startFolder}`);
if (!values['no-open']) open(first);
if (process.stdin.isTTY) process.stdin.on('data', show);

let closing = false;
async function close() {
  if (closing) process.exit(1);
  closing = true;
  app.server.closeAllConnections();
  app.server.close();
  await tasks.close();
  if (demoDir) fs.rmSync(demoDir, { recursive: true, force: true, maxRetries: 5 });
  process.exit(0);
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
