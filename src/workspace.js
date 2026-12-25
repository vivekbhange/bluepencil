// The copy a task works in, and the way back into the project.
//
// Next to the copy lives a second, hidden Git store ("the record") that only Bluepencil uses. It holds every file as it
// was when the copy was made, byte for byte. So the review never depends on anything the agent can change (the copy's
// own .git, its settings or attributes), and Undo has the exact old contents.

import { isUtf8 } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSecretName } from './command.js';
import { oddity } from '../web/diff.js';
import { git, lines0 } from './git.js';
import { gitSettings, realLocation } from './policy.js';

const fsp = fs.promises;
const WIN = process.platform === 'win32';
export const LIMITS = { files: 30_000, bytes: 1024 ** 3, patch: 400_000 };
const HEAVY = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.next', '.cache', 'dist', 'build', 'target']);

/** A problem the person can do something about; its message is shown as it is. */
export class WorkspaceError extends Error {}

async function each(items, fn, width = 16) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

/** Checks the folder a task should work on. Returns its real path. */
export function checkProject(folder, dataDir) {
  const given = String(folder ?? '').trim().replace(/^~(?=$|[\\/])/, os.homedir());
  if (!given || !path.isAbsolute(given)) throw new WorkspaceError('Enter the full path of your project folder.');
  let real;
  try {
    real = fs.realpathSync.native(given);
    if (!fs.statSync(real).isDirectory()) throw new Error();
  } catch {
    throw new WorkspaceError(`There is no folder at ${given}.`);
  }
  const contains = (outer, inner) => {
    const rel = path.relative(outer, inner);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  if (contains(real, os.homedir()) || path.dirname(real) === real) throw new WorkspaceError('That is a whole home folder or drive. Choose the folder of one project.');
  if (dataDir && (contains(real, realLocation(dataDir)) || contains(realLocation(dataDir), real))) throw new WorkspaceError("That folder holds Bluepencil's own copies. Choose your project instead.");
  return real;
}

/** The project's files: what Git tracks or would track, else everything but well-known build and package folders. */
async function listFiles(project) {
  const inside = await git(['rev-parse', '--is-inside-work-tree'], { cwd: project, ok: [0, 128] });
  if (inside.code === 0 && inside.out.toString().trim() === 'true') {
    const tracked = new Set(lines0((await git(['ls-files', '-z'], { cwd: project })).out));
    const extra = lines0((await git(['ls-files', '-z', '--others', '--exclude-standard'], { cwd: project })).out);
    const top = (await git(['rev-parse', '--show-prefix'], { cwd: project })).out.toString().trim() === '';
    return { files: [...new Set([...tracked, ...extra])], tracked, repo: top };
  }
  const files = [];
  const walk = async (dir) => {
    for (const d of await fsp.readdir(path.join(project, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (!HEAVY.has(d.name)) await walk(rel);
      } else files.push(rel);
      if (files.length > LIMITS.files) return;
    }
  };
  await walk('');
  return { files, tracked: new Set(), repo: false };
}

const NO_CONFIG = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: WIN ? 'NUL' : '/dev/null' };
const recordEnv = (dir) => ({ GIT_DIR: path.join(dir, 'record.git'), GIT_WORK_TREE: path.join(dir, 'copy'), ...NO_CONFIG });
const record = (dir, args, opts = {}) => git(args, { cwd: path.join(dir, 'copy'), ...opts, env: { ...recordEnv(dir), ...opts.env } });

async function snapshot(dir, force) {
  await record(dir, ['add', '-A', ...(force ? ['-f'] : []), '--', '.']);
  return (await record(dir, ['write-tree'])).out.toString().trim();
}

/**
 * Makes the copy of `project` in `dir`. Uncommitted work comes along; ignored files, package folders and files that look
 * like secrets do not. Returns what the task remembers: `{ copy, base, files, leftOut, cleanHistory, settings }`.
 */
export async function makeCopy(project, dir) {
  const { files, repo } = await listFiles(project);
  if (files.length > LIMITS.files) throw new WorkspaceError(`This folder has more than ${LIMITS.files.toLocaleString('en')} files. Choose a smaller project folder.`);
  const copy = path.join(dir, 'copy');
  await fsp.mkdir(dir, { recursive: true });
  if (repo) {
    // The history comes along, in a repository of its own without a remote: nothing done there reaches the project.
    const commits = await git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: project, ok: [0, 1, 128] });
    if (commits.code === 0) {
      // --no-local: only what the current branch reaches comes along, not dropped commits or files that were staged once.
      await git(['clone', '-q', '--no-local', '--single-branch', '--no-checkout', '--no-tags', '--', project, copy], { cwd: dir, timeout: 600_000 });
      await git(['remote', 'remove', 'origin'], { cwd: copy, ok: [0, 2, 128] });
    }
  }
  await fsp.mkdir(copy, { recursive: true });

  const known = new Set(files);
  const leftOut = [];
  let bytes = 0;
  let count = 0;
  const made = new Set();
  await each(files, async (rel) => {
    const from = path.join(project, rel);
    if (isSecretName(rel)) return void leftOut.push(rel);
    let st;
    try {
      st = await fsp.lstat(from);
      // A link is copied as the file it leads to, only when that file is copied too.
      if (st.isSymbolicLink()) {
        const real = path.relative(project, await fsp.realpath(from));
        if (isSecretName(real) || !known.has(real.split(path.sep).join('/'))) return void leftOut.push(rel);
        st = await fsp.stat(from);
      }
    } catch {
      return; // deleted in the project, not committed yet
    }
    if (!st.isFile()) return void (st.isDirectory() && leftOut.push(rel)); // a submodule
    bytes += st.size;
    if (bytes > LIMITS.bytes) throw new WorkspaceError('This folder is larger than 1 GB. Choose a smaller project folder.');
    const to = path.join(copy, rel);
    const parent = path.dirname(to);
    if (!made.has(parent)) {
      await fsp.mkdir(parent, { recursive: true });
      made.add(parent);
    }
    await fsp.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
    count++;
  });
  let cleanHistory = false;
  if (repo && fs.existsSync(path.join(copy, '.git'))) {
    await git(['reset', '-q'], { cwd: copy });
    // Every name a file ever had. When that takes too long, the answer is the careful one.
    const names = await git(['-c', 'log.showRoot=true', 'log', '--all', '--diff-merges=separate', '--diff-filter=A', '--no-renames', '--name-only', '--format=', '-z'], { cwd: copy, timeout: 20_000, env: NO_CONFIG }).catch(() => null);
    cleanHistory = names !== null && !lines0(names.out).some((f) => isSecretName(f.trim()));
  }

  await git(['init', '-q', '--bare', '--object-format=sha1', path.join(dir, 'record.git')], { cwd: dir });
  for (const [k, v] of [['core.bare', 'false'], ['core.autocrlf', 'false'], ['core.longpaths', 'true'], ['core.quotepath', 'false'], ['core.fsmonitor', 'false'], ['gc.auto', '0'], ['core.fileMode', String(!WIN)], ['advice.addEmbeddedRepo', 'false']]) await record(dir, ['config', k, v]);
  await fsp.mkdir(path.join(dir, 'record.git', 'info'), { recursive: true });
  // Byte for byte: no line ending or other conversion, whatever the project's .gitattributes says. And `!diff`: that file
  // cannot declare a text file to be binary either, which would hide its change from the review.
  await fsp.writeFile(path.join(dir, 'record.git', 'info', 'attributes'), '* -text -ident -filter -working-tree-encoding !diff\n');
  await fsp.writeFile(path.join(dir, 'record.git', 'info', 'exclude'), 'node_modules/\n.venv/\nvenv/\n__pycache__/\n');
  const base = await snapshot(dir, true);
  return { copy, base, files: count, leftOut: leftOut.sort(), cleanHistory, settings: repo ? gitSettings(copy) : null };
}

const RUNS = /(^|\/)(package\.json|\.npmrc|\.husky\/.+|\.vscode\/(tasks|launch|settings)\.json|\.claude\/.+|\.mcp\.json|Makefile|Dockerfile|docker-compose[^/]*\.ya?ml|setup\.py|conftest\.py|\.envrc|[^/]+\.(ps1|sh|bat|cmd|psm1))$/i;
const CI = /(^|\/)(\.github\/(workflows|actions)\/.+|\.gitlab-ci\.yml|\.circleci\/.+|azure-pipelines\.yml|Jenkinsfile)$/i;
const TEXT = /(^|\/)\.?[^./]+$|\.([cm]?[jt]sx?|json[c5l]?|py|rb|php|pl|lua|r|go|rs|java|kts?|swift|[ch](pp|xx|s)?|cc|hh|cs|fs|vb|sql|html?|css|scss|less|vue|svelte|astro|xml|svg|ya?ml|toml|ini|cfg|conf|properties|gradle|tf|md|mdx|rst|adoc|tex|txt|log|csv|tsv|env|lock|patch|diff|reg|vbs|ps[dm]?1|bash|zsh|fish|nix|graphql|gql|proto|prisma|cmake|mk|groovy|scala|dart|clj|exs?|erl|hs|ml|nim|zig|mm?|py[iw]|ipynb|csproj|sln|plist|xhtml|aspx?|cshtml|jsp|phtml|inc|awk|tcl|vim|wsf|hta|applescript|service|rake|gemspec|sol|hbs|ejs|pug|liquid|twig|j2|tmpl|tpl)$/i;
function noteFor(file) {
  if (CI.test(file)) return 'Runs on your build server';
  if (RUNS.test(file)) return 'Can run commands on your computer';
  return null;
}

/** What the agent changed since the copy was made (or last approved). `tree` names this exact state. */
export async function changes(dir, base) {
  const tree = await snapshot(dir, false);
  if (tree === base) return { tree, files: [] };
  const raw = lines0((await record(dir, ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', base, tree])).out);
  const files = [];
  for (let i = 0; i < raw.length; i += 2) {
    const [oldMode, mode, oldSha, sha, status] = raw[i].slice(1).split(' ');
    const file = raw[i + 1];
    // Only plain files travel. Links and nested repositories could point anywhere.
    const plain = [oldMode, mode].every((m) => /^(100644|100755|000000)$/.test(m));
    const named = !file.includes('\uFFFD');
    files.push({ path: file, status: status[0], oldSha, sha, mode, oldMode, note: !plain ? 'Links and nested repositories stay in the copy' : named ? noteFor(file) : 'Its name cannot be shown, so it stays in the copy', skipped: !plain || !named, added: 0, removed: 0, binary: false });
  }
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const line of lines0((await record(dir, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base, tree])).out)) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(line);
    const f = m && byPath.get(m[3]);
    if (f) Object.assign(f, m[1] === '-' ? { binary: true } : { added: Number(m[1]), removed: Number(m[2]) });
  }
  // What the person could overlook is said on the file itself, and such a file is theirs to choose.
  const warn = (f, why) => why && Object.assign(f, { odd: true, note: f.note ? `${why}. ${f.note}` : why });
  const shown = await bodies(dir, base, tree, files);
  await each(files, async (f) => {
    if (f.skipped) return;
    if (oddity(f.path)) warn(f, 'Its name has hidden or look-alike characters');
    if (!f.binary) return void warn(f, strange(shown?.get(f) ?? (await bodyOf(dir, base, tree, f.path))));
    // One hidden character makes Git call a program "binary" and show nothing of it. Such a file is shown.
    if (!TEXT.test(f.path) && !RUNS.test(f.path)) return;
    const body = await bodyOf(dir, base, tree, f.path);
    const lines = body.toString('latin1').split('\n');
    Object.assign(f, { binary: false, added: lines.filter((l) => l[0] === '+').length, removed: lines.filter((l) => l[0] === '-').length });
    warn(f, body.length > LIMITS.patch ? TOO_LONG : 'Has hidden characters that do not belong in a text file');
  });
  return { tree, files };
}

const TOO_LONG = 'Too long to show all of it';
/** Why the change of a text file needs a second look, or null. Only what is new counts. */
function strange(body) {
  if (body.length > LIMITS.patch) return TOO_LONG;
  const added = [];
  for (const line of body.toString('latin1').split('\n')) if (line[0] === '+') added.push(line.slice(1).replace(/\r$/, ''));
  // The mark many Windows programs put at the start of a file.
  if (/^@@ -\S+ \+1[ ,]/.test(body.subarray(0, 80).toString('latin1'))) added[0] = added[0]?.replace(/^\xEF\xBB\xBF/, '');
  const bytes = Buffer.from(added.join('\n'), 'latin1');
  return isUtf8(bytes) ? oddity(bytes.toString('utf8')) : 'Has characters that cannot be shown';
}

const DIFF = ['--no-color', '--no-renames', '--no-ext-diff', '--no-textconv'];
/** A file's part of a diff, without the lines above its first change. */
const afterHead = (part) => part.subarray(part.indexOf('\n@@ ') + 1 || part.length);
const bodyOf = async (dir, base, tree, file) => afterHead((await record(dir, ['--literal-pathspecs', 'diff', '--text', ...DIFF, base, tree, '--', file])).out);

/** The changes of all files at once, by file, or null when the parts do not fit the list. */
async function bodies(dir, base, tree, files) {
  const { out } = await record(dir, ['diff', ...DIFF, base, tree]);
  const starts = [];
  // Every line of a change starts with a sign, so this can only be the head of the next file.
  for (let at = 0; at >= 0 && at < out.length; at = out.indexOf('\ndiff --git ', at) + 1 || -1) starts.push(at);
  // A file that became a link, or the other way round, has two parts.
  const owners = files.flatMap((f) => (f.status === 'T' ? [f, f] : [f]));
  return owners.length === starts.length ? new Map(owners.map((f, i) => [f, afterHead(out.subarray(starts[i], starts[i + 1]))])) : null;
}

const TREE = /^[0-9a-f]{40}$/;
/** The change of one file as text. */
export async function patchOf(dir, base, tree, file) {
  if (!TREE.test(base) || !TREE.test(tree)) throw new WorkspaceError('Unknown version.');
  const body = await bodyOf(dir, base, tree, file);
  return { patch: body.subarray(0, LIMITS.patch).toString('utf8'), cut: body.length > LIMITS.patch };
}

const shaOf = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const blob = async (dir, sha) => (await record(dir, ['cat-file', 'blob', sha])).out;

/** Where a changed file goes in the project, or null when its path would lead elsewhere. */
function target(project, rel) {
  const parts = rel.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..' || /^(\.git|git~\d+)$/i.test(s.replace(/[. ]+$/, ''))) || (WIN && /[\\:]/.test(rel))) return null;
  const to = path.join(project, ...parts);
  // Every folder on the way must really be in the project, also when one is a link.
  return realLocation(to) === path.join(realLocation(project), ...parts) ? to : null;
}

async function current(to) {
  try {
    const st = await fsp.lstat(to);
    if (!st.isFile()) return { other: true };
    return { sha: shaOf(await fsp.readFile(to)), mode: st.mode & 0o777 };
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { missing: true };
    throw e;
  }
}

/** Writes a file in one step. `was` is how it was found: when it is different by now, the person just saved it. */
async function put(to, bytes, mode, was) {
  const tmp = path.join(path.dirname(to), `.bluepencil-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await fsp.writeFile(tmp, bytes, { flag: 'wx' });
    // Set apart from writing: the umask takes bits off a new file's mode.
    if (!WIN) await fsp.chmod(tmp, mode);
    const now = await current(to);
    if (now.other || now.sha !== was.sha) throw new Error(`${path.basename(to)} was changed at this moment.`);
    await fsp.rename(tmp, to);
  } catch (e) {
    await fsp.rm(tmp, { force: true });
    throw e;
  }
}

async function makeParents(project, to, created) {
  const missing = [];
  for (let d = path.dirname(to); d !== project && !fs.existsSync(d); d = path.dirname(d)) missing.unshift(d);
  for (const d of missing) {
    await fsp.mkdir(d, { recursive: true });
    created.push(path.relative(project, d));
  }
}

const newMode = (f, now) => (now?.mode ? (f.mode === '100755' ? now.mode | 0o111 : f.oldMode === '100755' ? now.mode & ~0o111 : now.mode) : f.mode === '100755' ? 0o755 : 0o644);

/** Which of these files cannot go into the project right now, and why. Changes nothing. */
export async function conflicts(project, files) {
  const found = [];
  await each(files, async (f) => {
    const to = f.skipped ? null : target(project, f.path);
    if (!to) return void found.push({ path: f.path, why: 'This cannot be put into your project.' });
    const now = await current(to);
    const same = now.missing ? f.status === 'A' || f.status === 'D' : now.sha === f.oldSha || now.sha === f.sha;
    if (!same) found.push({ path: f.path, why: changedWhy(f, now) });
  });
  return found.sort((a, b) => (a.path < b.path ? -1 : 1));
}

const changedWhy = (f, now) => (now.other ? 'Your project has a folder or a link with this name.' : now.missing ? 'You deleted this file since the copy was made.' : f.status === 'A' ? 'Your project now has a different file with this name.' : 'You changed this file since the copy was made.');
/** Whether a file may be run counts only where that is what the agent changed. Windows does not know it. */
const runs = (f, now, mode) => WIN || f.status !== 'M' || f.mode === f.oldMode || Boolean(now.mode & 0o111) === (mode === '100755');
const ready = (f, now) => (f.status === 'A' ? Boolean(now.missing) : now.sha === f.oldSha);
const isOld = (f, now) => ready(f, now) && runs(f, now, f.oldMode);
const isNew = (f, now) => (f.status === 'D' ? Boolean(now.missing) : now.sha === f.sha && runs(f, now, f.mode));

/**
 * Puts the chosen files into the project: all of them, or none when one is in the way or cannot be written. `save`
 * stores the receipt before the first file is written, so an interrupted approval can be undone too.
 */
export async function approve(project, dir, base, tree, files, save) {
  const inTheWay = await conflicts(project, files);
  if (inTheWay.length) return { conflicts: inTheWay };
  const receipt = { at: Date.now(), base, files: [], folders: [] };
  for (const f of files) {
    const { path: p, status, oldSha, sha, mode, oldMode } = f;
    // A file that is like this already is not ours to undo.
    const now = await current(target(project, p));
    receipt.files.push({ path: p, status, oldSha, sha, mode, oldMode, ours: !isNew(f, now), ...(status === 'D' && !WIN ? { was: now.mode } : {}) });
  }
  // What is approved is the new starting point; files left out still show as changes. Worked out before anything is
  // written, so that nothing can fail afterwards.
  const index = path.join(dir, `index-${process.pid}-${Date.now()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    await record(dir, ['read-tree', base], { env });
    await record(dir, ['update-index', '-z', '--index-info'], { env, input: files.map((f) => `${f.mode === '000000' ? '0' : f.mode} ${f.sha}\t${f.path}\0`).join('') });
    receipt.next = (await record(dir, ['write-tree'], { env })).out.toString().trim();
  } finally {
    await fsp.rm(index, { force: true });
  }
  await save(receipt);

  const wrote = new Set();
  const takeBack = () => undo(project, dir, { ...receipt, files: receipt.files.filter((f) => wrote.has(f)) });
  try {
    for (const f of receipt.files) {
      const bytes = f.status === 'D' ? null : await blob(dir, f.sha);
      const to = target(project, f.path);
      // Looked at again right before writing: the person may be working on it at this moment.
      const now = to ? await current(to) : { other: true };
      if (isNew(f, now)) {
        f.ours = false;
        continue;
      }
      if (!ready(f, now)) {
        const { kept, failed } = await takeBack();
        if (failed.length) throw new Error(`${f.path} was changed in the meantime.`);
        return { conflicts: [{ path: f.path, why: changedWhy(f, now) }, ...kept.map((p) => ({ path: p, why: 'You changed this file while the approval was running.' }))] };
      }
      if (f.status === 'D') await fsp.rm(to);
      else {
        await makeParents(project, to, receipt.folders);
        await put(to, bytes, newMode(f, now), now);
      }
      f.ours = true;
      wrote.add(f);
    }
    // In here, so that an approval that cannot be remembered is taken back: without its receipt there is no Undo.
    await save(receipt);
  } catch (e) {
    const { kept, failed } = await takeBack();
    const yours = kept.length ? `You changed ${kept.join(', ')} in the meantime, so that was left as it is. ` : '';
    const error = new WorkspaceError(yours + (failed.length ? `Only a part could be written (${e.message}), and these files could not be put back yet: ${failed.join(', ')}. Make room on the disk or close programs that use them, then press Undo.` : `A file could not be written, so your project was put back as it was. ${e.message}`));
    // What is back already is not ours any more: the person may make the same file later.
    for (const f of receipt.files) f.ours = failed.includes(f.path);
    // The receipt has to be kept as long as something of it is in the project.
    error.receipt = failed.length ? receipt : null;
    throw error;
  }
  return { receipt };
}

/** Takes an approval back. `kept`: files changed since then, left alone; `failed`: files that could not be written, to try again. */
export async function undo(project, dir, receipt) {
  const kept = [];
  const failed = [];
  const ours = receipt.files.filter((f) => f.ours);
  // On a drive that is not plugged in, everything looks deleted.
  if (!fs.existsSync(project)) return { kept, failed: ours.map((f) => f.path) };
  const back = async (f) => {
    try {
      const to = target(project, f.path);
      // Fetched before the file is looked at: what the person saves in between must be noticed.
      const bytes = f.status === 'A' ? null : await blob(dir, f.oldSha);
      const now = to ? await current(to) : { other: true };
      if (isOld(f, now)) return;
      if (!isNew(f, now)) {
        // Still a folder here, because one of our own files in it could not be removed: to try again as well.
        (now.other && failed.some((p) => p.startsWith(`${f.path}/`)) ? failed : kept).push(f.path);
      } else if (f.status === 'A') await fsp.rm(to);
      else {
        await makeParents(project, to, []);
        await put(to, bytes, f.was ?? newMode({ mode: f.oldMode, oldMode: f.mode }, now), now);
      }
    } catch {
      failed.push(f.path);
    }
  };
  // New files first, then the folders made for them (deepest first; one with something else in it stays): a file that was
  // there before may have the name of such a folder.
  for (const f of ours) if (f.status === 'A') await back(f);
  for (const d of [...receipt.folders].reverse()) await fsp.rmdir(path.join(project, d)).catch(() => {});
  for (const f of ours) if (f.status !== 'A') await back(f);
  return { kept, failed };
}
