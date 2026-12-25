// Tasks: their life from the first message to the approval, kept on disk so nothing is lost when Bluepencil closes.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { decide, grantText } from './policy.js';
import { WorkspaceError, approve, changes, checkProject, conflicts, makeCopy, patchOf, undo } from './workspace.js';

const fsp = fs.promises;
const clip = (s, n) => ([...String(s)].length > n ? `${[...String(s)].slice(0, n - 1).join('')}…` : String(s));

export class TaskError extends Error {}

/**
 * Status of a task:
 *   waiting   in line for a free place      copying  making the copy          working  the agent is at it
 *   review    stopped, with changes to look at                                done     stopped, nothing to look at
 *   approved  its changes are in the project                                  failed   ended with a problem
 * `cards` are open questions: a working task with one needs the person.
 */
export class Tasks extends EventEmitter {
  constructor({ dataDir, engine, atOnce = 3 }) {
    super();
    this.dir = path.join(dataDir, 'tasks');
    this.dataDir = dataDir;
    this.engine = engine;
    this.atOnce = atOnce;
    this.tasks = new Map();
    this.live = new Map(); // id → { abort, cards: Map<cardId, resolve> }
    this.locks = new Map();
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const id of fs.readdirSync(this.dir)) {
      try {
        const t = JSON.parse(fs.readFileSync(path.join(this.dir, id, 'task.json'), 'utf8'));
        if (['waiting', 'copying', 'working'].includes(t.status)) Object.assign(t, { status: 'failed', problem: 'Bluepencil was closed while this task was running. Send a message to go on.' });
        t.cards = [];
        this.tasks.set(t.id, t);
        this.save(t);
      } catch {}
    }
  }

  folder(id) {
    return path.join(this.dir, id);
  }
  get(id) {
    const t = this.tasks.get(id);
    if (!t) throw new TaskError('This task does not exist any more.');
    return t;
  }
  list() {
    return [...this.tasks.values()].sort((a, b) => b.at - a.at);
  }
  save(t) {
    t.changedAt = Date.now();
    const file = path.join(this.folder(t.id), 'task.json');
    fs.writeFileSync(`${file}.new`, JSON.stringify(t, null, 1), { mode: 0o600 });
    fs.renameSync(`${file}.new`, file);
    this.emit('task', t);
  }
  log(t, entry) {
    const e = { at: Date.now(), ...entry };
    fs.appendFileSync(path.join(this.folder(t.id), 'log.jsonl'), `${JSON.stringify(e)}\n`, { mode: 0o600 });
    this.emit('entry', t.id, e);
  }
  async history(id) {
    this.get(id);
    const text = await fsp.readFile(path.join(this.folder(id), 'log.jsonl'), 'utf8').catch(() => '');
    return text.split('\n').filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return []; // the last line of a sudden stop
      }
    });
  }
  /** One change of a task's files at a time: an approval never meets a second one, or an undo. */
  async alone(id, fn) {
    const before = this.locks.get(id) ?? Promise.resolve();
    const mine = before.catch(() => {}).then(fn);
    this.locks.set(id, mine);
    try {
      return await mine;
    } finally {
      if (this.locks.get(id) === mine) this.locks.delete(id);
    }
  }

  create({ project, prompt, budget }) {
    const text = String(prompt ?? '').trim();
    if (!text) throw new TaskError('Write what should be done.');
    const limit = budget === undefined || budget === null || budget === '' ? null : Number(budget);
    if (limit !== null && !(limit > 0 && limit <= 1000)) throw new TaskError('The spending limit has to be a number above 0.');
    const real = checkProject(project, this.dataDir);
    const id = crypto.randomBytes(4).toString('hex');
    fs.mkdirSync(this.folder(id), { mode: 0o700 });
    const t = { id, at: Date.now(), project: real, title: clip(text.split('\n')[0], 90), budget: limit, status: 'waiting', cards: [], grants: [], cost: 0, next: text, files: null };
    this.tasks.set(id, t);
    this.save(t);
    this.log(t, { kind: 'person', text });
    this.pump();
    return t;
  }

  /** Another message for a task that is not running. */
  reply(id, text) {
    const t = this.get(id);
    const message = String(text ?? '').trim();
    if (!message) throw new TaskError('Write a message first.');
    if (this.live.has(id) || t.status === 'waiting') throw new TaskError('The agent is still working. Stop it first, or wait until it is done.');
    Object.assign(t, { status: 'waiting', next: message, problem: null });
    this.save(t);
    this.log(t, { kind: 'person', text: message });
    this.pump();
    return t;
  }

  pump() {
    const waiting = this.list().filter((t) => t.status === 'waiting').reverse();
    for (const t of waiting) {
      if (this.live.size >= this.atOnce) return;
      this.live.set(t.id, { abort: new AbortController(), cards: new Map() });
      this.turn(t).catch((e) => {
        t.status = 'failed';
        t.problem = e instanceof WorkspaceError ? e.message : `Something went wrong: ${e.message}`;
      }).finally(() => {
        this.live.delete(t.id);
        t.cards = [];
        if (this.tasks.has(t.id)) this.save(t);
        this.pump();
      });
    }
  }

  async turn(t) {
    const { abort } = this.live.get(t.id);
    const dir = this.folder(t.id);
    if (!t.base) {
      t.status = 'copying';
      this.save(t);
      await fsp.rm(path.join(dir, 'copy'), { recursive: true, force: true });
      await fsp.rm(path.join(dir, 'record.git'), { recursive: true, force: true });
      const made = await makeCopy(t.project, dir);
      t.base = made.base;
      t.leftOut = made.leftOut.slice(0, 50);
      t.cleanHistory = made.cleanHistory;
      t.settings = made.settings;
      this.log(t, { kind: 'copy', files: made.files, leftOut: t.leftOut });
    }
    const root = path.join(dir, 'copy');
    const prompt = t.next;
    if (!abort.signal.aborted) {
      t.status = 'working';
      this.save(t);
    }
    const r = abort.signal.aborted ? { stopped: true } : await this.engine({
      root, prompt, session: t.session, budget: t.budget, signal: abort.signal,
      emit: (e) => this.log(t, e),
      gate: (tool, input, signal) => this.gate(t, root, tool, input, signal),
      ask: (questions, signal) => this.question(t, questions, signal),
    });
    t.next = null;
    if (r.session) t.session = r.session;
    if (typeof r.cost === 'number') t.cost = Math.max(t.cost, r.cost);
    if (r.text && r.ok) this.log(t, { kind: 'result', text: r.text });
    if (r.stopped) this.log(t, { kind: 'note', text: 'You stopped the agent.' });
    t.problem = !r.ok && !r.stopped ? r.text : null;
    await this.alone(t.id, () => this.look(t));
    t.status = t.problem && !t.files.length ? 'failed' : t.files.length ? 'review' : t.approval ? 'approved' : 'done';
  }

  async look(t) {
    const c = await changes(this.folder(t.id), t.base);
    t.tree = c.tree;
    t.files = c.files;
  }

  /** Decides about one step of the agent; waits for the person when the gate says so. */
  async gate(t, root, tool, input, signal) {
    const d = decide(tool, input, { root, grants: new Set(t.grants), cleanHistory: t.cleanHistory, settings: t.settings ?? null });
    const step = { kind: 'step', tool, text: clip(d.summary, 2000) };
    if (d.decision === 'allow') {
      this.log(t, { ...step, mark: d.granted ? 'granted' : 'ran' });
      return { ok: true, message: 'Allowed.', input: d.input && { ...input, ...d.input } };
    }
    if (d.decision === 'block') {
      this.log(t, { ...step, mark: 'blocked', reason: d.reason });
      return { ok: false, message: d.reason };
    }
    const a = await this.card(t, { kind: 'permission', text: d.summary, command: Boolean(d.command), reason: d.reason, danger: Boolean(d.danger), grant: d.danger ? null : grantText(d.grant) }, signal);
    if (a.choice === 'task' && d.grant && !d.danger) t.grants.push(d.grant);
    const ok = a.choice === 'once' || a.choice === 'task';
    this.log(t, { ...step, mark: ok ? 'approved' : 'refused', reason: a.note || undefined });
    return { ok, message: ok ? 'The person allowed it.' : `The person did not allow this.${a.note ? ` They said: ${a.note}` : ''}` };
  }

  async question(t, questions, signal) {
    const clean = questions.slice(0, 4).map((q) => ({ question: String(q.question), multiSelect: Boolean(q.multiSelect), options: (q.options ?? []).slice(0, 6).map((o) => ({ label: String(o.label), description: String(o.description ?? '') })) }));
    const a = await this.card(t, { kind: 'question', questions: clean }, signal);
    if (!a.answers) return null;
    const answers = Object.fromEntries(clean.map((q) => [q.question, clip(a.answers[q.question] ?? '', 2000)]));
    this.log(t, { kind: 'answer', answers });
    return answers;
  }

  card(t, card, signal) {
    const live = this.live.get(t.id);
    const id = crypto.randomBytes(4).toString('hex');
    return new Promise((resolve) => {
      const end = (answer) => {
        if (!live.cards.delete(id)) return;
        t.cards = t.cards.filter((c) => c.id !== id);
        this.save(t);
        resolve(answer);
      };
      const cancel = () => end({ choice: 'no' });
      live.cards.set(id, end);
      t.cards = [...t.cards, { id, at: Date.now(), ...card }];
      this.save(t);
      for (const s of [signal, live.abort.signal]) {
        if (s?.aborted) return cancel();
        s?.addEventListener('abort', cancel, { once: true });
      }
    });
  }

  answer(id, cardId, answer) {
    this.get(id);
    const end = this.live.get(id)?.cards.get(cardId);
    if (!end) throw new TaskError('This question is not open any more.');
    const a = answer ?? {};
    if (a.answers ? typeof a.answers !== 'object' : !['once', 'task', 'no'].includes(a.choice)) throw new TaskError('Choose one of the answers.');
    end({ choice: a.choice, answers: a.answers, note: a.note ? clip(String(a.note).trim(), 2000) : '' });
  }

  stop(id) {
    const t = this.get(id);
    if (this.live.has(id)) this.live.get(id).abort.abort();
    else if (t.status === 'waiting') {
      t.status = t.files?.length ? 'review' : 'done';
      this.save(t);
    }
  }

  idle(id) {
    const t = this.get(id);
    if (this.live.has(id)) throw new TaskError('The agent is still working. Stop it first.');
    return t;
  }

  patch(id, file) {
    const t = this.get(id);
    if (!t.tree || !t.files?.some((f) => f.path === file)) throw new TaskError('This file has no changes.');
    return patchOf(this.folder(id), t.base, t.tree, file);
  }

  async conflicts(id) {
    const t = this.get(id);
    return t.files?.length ? conflicts(t.project, t.files) : [];
  }

  /** Puts files into the project. `tree` is the version the person looked at: a newer one is not approved unseen. */
  approve(id, { paths, tree }) {
    return this.alone(id, async () => {
      const t = this.idle(id);
      if (tree !== t.tree) throw new TaskError('The changes are different now. Look at them again first.');
      const chosen = t.files.filter((f) => paths?.includes(f.path));
      if (!chosen.length) throw new TaskError('Choose at least one file.');
      if (!fs.existsSync(t.project)) throw new TaskError(`Your project is not at ${t.project} any more.`);
      // Approvals stack up, so each one can be undone, the newest first.
      const before = t.approval ?? null;
      const put = (receipt) => {
        t.approval = receipt;
        this.save(t);
      };
      let r;
      try {
        r = await approve(t.project, this.folder(id), t.base, t.tree, chosen, async (receipt) => put({ ...receipt, before }));
      } catch (e) {
        t.approval = e.receipt ? { ...e.receipt, before } : before;
        // The disk may be full. Then the receipt from before the first file is still there, and what went wrong is said.
        try {
          this.save(t);
        } catch {}
        throw e;
      }
      if (r.conflicts) {
        put(before);
        return r;
      }
      t.base = r.receipt.next;
      await this.look(t);
      t.status = t.files.length ? 'review' : 'approved';
      this.save(t);
      this.log(t, { kind: 'note', text: `You approved ${chosen.length === 1 ? chosen[0].path : `${chosen.length} files`}. ${chosen.length === 1 ? 'It is' : 'They are'} in your project now.` });
      return {};
    });
  }

  undo(id) {
    return this.alone(id, async () => {
      const t = this.idle(id);
      if (!t.approval) throw new TaskError('There is nothing to undo.');
      if (!fs.existsSync(t.project)) throw new TaskError(`Your project is not at ${t.project} any more. Put the folder back, then undo.`);
      const { kept, failed } = await undo(t.project, this.folder(id), t.approval);
      if (failed.length) throw new TaskError(`These files could not be put back: ${failed.join(', ')}. Close programs that use them, then undo again.`);
      t.base = t.approval.base;
      t.approval = t.approval.before ?? null;
      await this.look(t);
      t.status = t.files.length ? 'review' : t.approval ? 'approved' : 'done';
      this.save(t);
      this.log(t, { kind: 'note', text: kept.length ? `You undid the approval. These files were changed since, so they were left as they are: ${kept.join(', ')}` : 'You undid the approval. Your project is as it was before.' });
      return { kept };
    });
  }

  /** Deletes the task with its copy. The project is not touched. */
  remove(id) {
    return this.alone(id, async () => {
      this.idle(id);
      await fsp.rm(this.folder(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      this.tasks.delete(id);
      this.emit('gone', id);
    });
  }

  async close() {
    for (const l of this.live.values()) l.abort.abort();
    for (let i = 0; i < 50 && this.live.size; i++) await new Promise((r) => setTimeout(r, 100));
  }
}
