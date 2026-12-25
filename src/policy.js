// The gate: decides about every tool call before it runs. The agent cannot change it and never sees it.
//
//   allow   runs now
//   ask     a card for the person
//   block   refused, with a sentence for the agent

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { classify, covered, isSecretName } from './command.js';

const WIN = process.platform === 'win32';

/** The real location of a path that may not exist yet: its nearest existing folder with links followed, plus the rest. */
export function realLocation(p) {
  let head = p;
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...rest);
    } catch (e) {
      // A dangling link exists but leads nowhere yet: writing to it would create its target.
      let link = null;
      try {
        link = fs.readlinkSync(head);
      } catch {}
      if (link !== null && e.code === 'ENOENT') return path.join(realLocation(path.resolve(path.dirname(head), link)), ...rest);
      const up = path.dirname(head);
      if (up === head) return p;
      rest.unshift(path.basename(head));
      head = up;
    }
  }
}

/** Where `p` is, seen from the copy: its path inside, or null when it is outside. */
export function insideCopy(root, p) {
  let given = String(p);
  if (given.includes('\0')) return null;
  // Git Bash writes C:\work as /c/work.
  if (WIN) given = given.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:');
  // Another program may read `~` or spaces around a path differently than Node does.
  if (/^~|^\s|\s$/.test(given)) return null;
  const full = path.resolve(root, given);
  // Only looking at a network path already connects to that computer, with the person's sign-in: never touch one.
  if (WIN && full.startsWith('\\\\') && !full.toLowerCase().startsWith(`${path.resolve(root).toLowerCase()}\\`)) return null;
  const rel = path.relative(realLocation(root), realLocation(full));
  if (rel === '') return '.';
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

/** The path that was checked, written so that no program can read it differently. */
const exact = (root, rel) => path.join(root, ...rel.split('/'));
/** Names the exact settings of the copy's own Git repository, or null without one. They can name programs to run. */
export function gitSettings(root) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(path.join(root, '.git', 'config'))).digest('hex');
  } catch {
    return null;
  }
}

const inGit = (rel) => rel.split('/').some((s) => /^(\.git|git~\d+)$/i.test(s.replace(/[. ]+$/, '')));
const allow = (summary, input) => ({ decision: 'allow', summary, ...(input ? { input } : {}) });
const ask = (summary, reason, more = {}) => ({ decision: 'ask', summary, reason, ...more });
const block = (summary, reason) => ({ decision: 'block', summary, reason });

function readFile(root, p, verb) {
  const rel = insideCopy(root, p);
  if (rel === null) return ask(`${verb} ${p}`, 'This is outside the copy of your project.', { danger: isSecretName(p), grant: isSecretName(p) ? undefined : `read:${path.resolve(root, p)}` });
  if (isSecretName(rel)) return ask(`${verb} ${rel}`, 'This file usually holds passwords or keys, and what the agent reads is sent to its model.', { danger: true });
  return allow(`${verb} ${rel}`, { file_path: exact(root, rel) });
}

function writeFile(root, p, verb, key = 'file_path') {
  const rel = insideCopy(root, p);
  if (rel === null) return block(`${verb} ${p}`, `Files outside the copy cannot be changed. Work in ${root}.`);
  if (rel === '.' || inGit(rel)) return block(`${verb} ${rel}`, "Git's own files cannot be changed.");
  // On Windows `name:stream` writes a hidden part of a file that the review would not show.
  // Names Windows reads differently (a dot or space at the end, CON, NUL) would make the review fail.
  if (WIN && (rel.includes(':') || rel.split('/').some((n) => /[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)))) return block(`${verb} ${rel}`, 'This file name is not allowed.');
  return allow(`${verb} ${rel}`, { [key]: exact(root, rel) });
}

const wildOutside = (pattern) => typeof pattern === 'string' && (path.isAbsolute(pattern) || /(^|[{,])\s*([~/\\]|[A-Za-z]:)/.test(pattern) || pattern.split(/[\\/{},]/).includes('..'));

/**
 * Decides about one tool call. `root`: the copy; `grants`: what the person allowed for the whole task.
 * `cleanHistory`: no file with secrets was ever committed, so Git may show old versions without asking.
 * `settings`: what `gitSettings` said when the copy was made.
 * `summary` says in a few words what the agent wants, `reason` why it needs a look; `input` replaces what was checked.
 */
export function decide(tool, input, { root, grants = new Set(), cleanHistory = false, settings = null }) {
  const d = judge(tool, input ?? {}, root, grants, cleanHistory, settings);
  if (d.decision === 'ask' && d.grant && !d.danger && grants.has(d.grant)) return { decision: 'allow', summary: d.summary, granted: true };
  return d;
}

function judge(tool, input, root, grants, cleanHistory, settings) {
  switch (tool) {
    case 'Read':
      return typeof input.file_path === 'string' ? readFile(root, input.file_path, 'Read') : block('Read', 'No file was named.');
    case 'Glob':
    case 'Grep': {
      const at = String(input.path ?? '.');
      const rel = insideCopy(root, at);
      const files = tool === 'Glob' ? input.pattern : input.glob;
      const summary = `Search for ${String(input.pattern ?? '')}${tool === 'Grep' && files ? ` in files like ${files}` : ''}${rel === '.' ? '' : ` in ${rel ?? at}`}`;
      if (tool === 'Grep' && typeof files === 'string' && isSecretName(files.replace(/[*?]/g, ''))) return ask(summary, 'These files usually hold passwords or keys, and what the agent reads is sent to its model.', { danger: true });
      if (rel === null || wildOutside(files)) return ask(summary, 'This looks outside the copy of your project.', { grant: `search:${JSON.stringify([tool, at, input.pattern ?? '', files ?? ''])}` });
      if (isSecretName(rel)) return readFile(root, at, 'Search');
      return allow(summary, { path: rel === '.' ? root : exact(root, rel) });
    }
    case 'Write':
      return typeof input.file_path === 'string' ? writeFile(root, input.file_path, 'Write') : block('Write', 'No file was named.');
    case 'Edit':
    case 'MultiEdit':
      return typeof input.file_path === 'string' ? writeFile(root, input.file_path, 'Edit') : block('Edit', 'No file was named.');
    case 'NotebookEdit':
      return typeof input.notebook_path === 'string' ? writeFile(root, input.notebook_path, 'Edit', 'notebook_path') : block('Edit', 'No file was named.');
    case 'Bash': {
      const command = String(input.command ?? '').trim();
      if (input.run_in_background) return block(command, 'Commands cannot run in the background here, because they would go on after the task ends. Run it in the foreground.');
      const c = classify(input.command);
      if (c.level === 'read') {
        // Git's settings can name programs to run. They have to be the ones Bluepencil made, not some the agent made up.
        if (c.git && (settings === null || gitSettings(root) !== settings)) return ask(command, 'Git has no settings of its own here, or they were changed, so what this would do is not certain.', { command: true, grant: `command:${command}` });
        if (c.history && !cleanHistory) return ask(command, "This can show old versions of files, and this project's history has files that usually hold passwords or keys.", { command: true, danger: true });
        return allow(command);
      }
      if (covered(command, grants)) return { decision: 'allow', summary: command, granted: true };
      return ask(command, c.reason, { command: true, danger: c.level === 'danger', grant: c.grant && (c.covers ? `command:${c.grant} …` : `command:${c.grant}`) });
    }
    case 'WebFetch': {
      let u;
      try {
        u = new URL(input.url);
      } catch {
        return block('Open a web page', 'That is not a web address.');
      }
      return ask(`Open ${u.href}`, 'A web address can carry information out of your project, and a page can try to give the agent instructions.', { grant: `web:${u.host}` });
    }
    case 'WebSearch':
      return ask(`Search the web for “${String(input.query ?? '')}”`, 'The search words leave your computer.', { grant: 'web-search' });
    default:
      return block(String(tool), 'This tool is not available here.');
  }
}

/** What "Allow for this task" covers, in words. */
export function grantText(grant) {
  if (!grant) return null;
  const [kind, ...rest] = grant.split(':');
  const what = rest.join(':');
  if (kind === 'web') return `Allow ${what} for this task`;
  if (kind === 'web-search') return 'Allow web searches for this task';
  if (kind === 'command' && what.endsWith(' …')) return `Allow “${what.slice(0, -2)}” for this task`;
  if (kind === 'command') return 'Allow this exact command for this task';
  return 'Allow this for this task';
}
