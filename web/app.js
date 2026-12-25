import { plain, rows } from './diff.js';

const $ = (id) => document.getElementById(id);
/** Makes an element. Text always goes in as text, so nothing an agent writes can become part of the page. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

// The start link leaves the key of this session behind the #. Kept for this address only, and never shown.
const fresh = /^#key=([\w-]+)$/.exec(location.hash);
if (fresh) {
  localStorage.setItem('key', fresh[1]);
  history.replaceState(null, '', '/');
}
const key = localStorage.getItem('key') ?? '';

const tasks = new Map();
let startFolder = '';
let demo = false;
let view = null; // what the sheet shows: { id, … } of a task, or null for the new task form

async function call(path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, { headers: { 'content-type': 'application/json', 'x-bluepencil': key }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  } catch {
    throw new Error('Bluepencil is not running. Start it again in the terminal.');
  }
  const data = await res.json().catch(() => ({ error: 'Open Bluepencil again with the link from the terminal.' }));
  if (!res.ok) throw new Error(data.error);
  return data;
}

/** Runs an action of a button: shows its problem next to it, and no second click goes out meanwhile. */
async function act(button, problem, fn) {
  problem.textContent = '';
  button.disabled = true;
  try {
    await fn();
  } catch (e) {
    problem.textContent = e.message;
  } finally {
    button.disabled = false;
  }
}
const problemLine = () => h('p', { class: 'problem', role: 'alert' });

const GROUPS = [
  ['Needs you', (t) => t.cards.length > 0],
  ['Ready to review', (t) => t.status === 'review'],
  ['Working', (t) => ['waiting', 'copying', 'working'].includes(t.status)],
  ['Earlier', () => true],
];
const groupOf = (t) => GROUPS.find(([, test]) => test(t))[0];
const folderName = (p) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const running = (t) => ['waiting', 'copying', 'working'].includes(t.status);
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function stateText(t) {
  if (t.cards.length) return t.cards[0].kind === 'question' ? 'Has a question' : 'Asks for permission';
  if (t.status === 'review') return count(t.files.length, 'file to review', 'files to review');
  return { waiting: 'In line', copying: 'Copying the project', working: 'Working', done: 'Done, nothing to review', approved: 'Approved', failed: 'Stopped with a problem' }[t.status];
}

function drawList() {
  const groups = new Map(GROUPS.map(([name]) => [name, []]));
  for (const t of [...tasks.values()].sort((a, b) => b.at - a.at)) groups.get(groupOf(t)).push(t);
  const focused = document.activeElement?.closest?.('#list a')?.hash;
  $('list').replaceChildren(...[...groups].filter(([, l]) => l.length).map(([name, l]) => h('section', {},
    h('h2', { class: name === 'Needs you' ? 'now' : '' }, name),
    h('ul', {}, l.map((t) => h('li', {}, h('a', { href: `#${t.id}`, 'aria-current': view?.id === t.id ? 'page' : null }, t.title, h('small', {}, `${folderName(t.project)}: ${stateText(t)}`))))))));
  if (focused) $('list').querySelector(`a[href="${focused}"]`)?.focus();
  const n = groups.get('Needs you').length;
  document.title = n ? `(${n}) Bluepencil` : 'Bluepencil';
}

// ---------- A new task ----------

function drawStart() {
  view = null;
  const problem = problemLine();
  const suggestions = h('datalist', { id: 'folders' });
  const recent = [...new Set([...tasks.values()].sort((a, b) => b.at - a.at).map((t) => t.project))];
  const folder = h('input', { id: 'folder', class: 'path', value: startFolder || recent[0] || '', autocomplete: 'off', spellcheck: false, required: true });
  folder.setAttribute('list', 'folders');
  let asked = 0;
  const suggest = async () => {
    const mine = ++asked;
    const { folders } = await call(`folders?path=${encodeURIComponent(folder.value)}`).catch(() => ({ folders: [] }));
    if (mine === asked) suggestions.replaceChildren(...[...new Set([...recent, ...folders])].map((value) => h('option', { value })));
  };
  folder.addEventListener('input', suggest);
  const prompt = h('textarea', { id: 'prompt', required: true, value: demo ? 'Make the bill split exact to the cent, and handle a table of zero people.' : '' });
  const budget = h('input', { id: 'budget', class: 'short', inputMode: 'decimal', value: demo ? '' : '2', 'aria-describedby': 'budget-hint' });
  const go = h('button', { class: 'primary', type: 'submit' }, 'Start task');
  const form = h('form', { class: 'start', onsubmit: (e) => {
    e.preventDefault();
    act(go, problem, async () => {
      const { task } = await call('tasks', { project: folder.value, prompt: prompt.value, budget: budget.value.trim().replace(',', '.') });
      tasks.set(task.id, task);
      location.hash = task.id;
    });
  } },
  h('div', { class: 'field' }, h('label', { htmlFor: 'prompt' }, 'What should be done?'), prompt),
  h('div', { class: 'field' }, h('label', { htmlFor: 'folder' }, 'Project folder'), folder, suggestions, h('p', { class: 'hint' }, 'The agent gets a copy, with your uncommitted work. Files with keys, like .env, stay out of it.')),
  !demo && h('div', { class: 'field' }, h('label', { htmlFor: 'budget' }, 'Spending limit in US dollars'), budget, h('p', { class: 'hint', id: 'budget-hint' }, 'The agent stops at this estimate. With a Claude subscription nothing extra is billed; it still limits how much of it a task uses.')),
  problem, h('div', { class: 'row' }, go));
  $('sheet').replaceChildren(h('div', { class: 'top' }, h('h2', {}, demo ? 'Try it on a sample project' : 'New task')), form);
  drawList();
  suggest();
  prompt.focus();
}

// ---------- A task ----------

const MARKS = { ran: ['Ran', ''], granted: ['Allowed', 'you'], approved: ['You allowed', 'you'], refused: ['You refused', 'no'], blocked: ['Blocked', 'no'] };
const item = (mark, cls, ...body) => h('li', {}, h('div', { class: `mark ${cls}` }, mark), h('div', { class: 'body' }, ...body));

function addEntry(e) {
  const log = view.log;
  // Steps that needed nobody fold into one line, so what did stands out.
  if (e.kind === 'step' && e.mark === 'ran') {
    if (!view.fold) {
      const summary = h('summary');
      const list = h('ul');
      view.fold = { summary, list };
      log.append(item('Ran', '', h('details', {}, summary, list)));
    }
    view.fold.list.append(h('li', { class: 'step' }, plain(e.text)));
    const n = view.fold.list.children.length;
    view.fold.summary.textContent = n === 1 ? plain(e.text) : count(n, 'step', 'steps in the copy');
    return;
  }
  view.fold = null;
  if (e.kind === 'person') log.append(item('You', 'you', h('p', { class: 'says' }, e.text)));
  else if (e.kind === 'says') view.said = log.appendChild(item('Agent', '', h('p', { class: 'says' }, e.text)));
  else if (e.kind === 'result') {
    // The last words of the agent and its result are the same text.
    if (view.said?.querySelector('.says')?.textContent === e.text) view.said.remove();
    log.append(item('Finished', '', h('p', { class: 'result' }, e.text)));
  } else if (e.kind === 'copy') {
    log.append(item('Copied', '', h('p', {}, count(e.files, 'file', 'files')), e.leftOut.length > 0 && h('p', { class: 'hint' }, `Left out: ${e.leftOut.join(', ')}`)));
  } else if (e.kind === 'answer') log.append(item('You', 'you', ...Object.entries(e.answers).map(([q, a]) => h('p', { class: 'says' }, h('span', { class: 'hint' }, q), `\n${a}`))));
  else if (e.kind === 'note') log.append(item('', '', h('p', { class: 'note hint' }, e.text)));
  else if (e.kind === 'step') {
    const [word, cls] = MARKS[e.mark] ?? ['', ''];
    log.append(item(word, cls, h('p', { class: `step${cls === 'no' ? ' refused' : ''}` }, plain(e.text)), e.reason && h('p', { class: 'hint' }, e.reason)));
  }
}

function permissionCard(t, c) {
  const problem = problemLine();
  const note = h('input', { id: `note-${c.id}`, 'aria-label': 'What to do instead', placeholder: 'What to do instead, if you refuse' });
  const send = (choice) => (e) => act(e.currentTarget, problem, () => call(`tasks/${t.id}/answer`, { card: c.id, answer: { choice, note: choice === 'no' ? note.value : '' } }));
  return h('section', { class: `card${c.danger ? ' danger' : ''}`, 'aria-label': 'The agent asks for permission' },
    h('h3', {}, c.command ? 'Run this command?' : `${plain(c.text)}?`),
    c.command && h('pre', {}, plain(c.text)),
    h('p', {}, c.reason),
    note,
    h('div', { class: 'row' },
      h('button', { type: 'button', class: c.danger ? 'warn' : 'primary', onclick: send('once') }, 'Allow once'),
      c.grant && h('button', { type: 'button', onclick: send('task') }, c.grant),
      h('button', { type: 'button', onclick: send('no') }, 'Refuse')),
    problem);
}

function questionCard(t, c) {
  const problem = problemLine();
  const go = h('button', { class: 'primary', type: 'submit' }, 'Send answer');
  const sets = c.questions.map((q, i) => {
    const other = h('input', { 'aria-label': 'Your own answer', placeholder: 'Or write your own answer' });
    const options = q.options.map((o) => ({ label: o.label, box: h('input', { type: q.multiSelect ? 'checkbox' : 'radio', name: `${c.id}-${i}` }), description: o.description }));
    return { q, other, options, el: h('fieldset', {}, h('legend', {}, q.question), options.map((o) => h('label', { class: 'option' }, o.box, h('span', {}, o.label, o.description && h('small', {}, o.description)))), other) };
  });
  return h('form', { class: 'card', 'aria-label': 'The agent has a question', onsubmit: (e) => {
    e.preventDefault();
    act(go, problem, async () => {
      const answers = {};
      for (const s of sets) {
        const picked = [...s.options.filter((o) => o.box.checked).map((o) => o.label), s.other.value.trim()].filter(Boolean);
        if (!picked.length) throw new Error('Choose an option or write an answer.');
        answers[s.q.question] = picked.join(', ');
      }
      await call(`tasks/${t.id}/answer`, { card: c.id, answer: { answers } });
    });
  } }, sets.map((s) => s.el), h('div', { class: 'row' }, go), problem);
}

function drawCards(t) {
  const open = new Set(t.cards.map((c) => c.id));
  for (const [id, el] of view.cards) {
    if (open.has(id)) continue;
    el.remove();
    view.cards.delete(id);
  }
  for (const c of t.cards) {
    if (view.cards.has(c.id)) continue; // kept as it is: something may be typed in it
    const el = c.kind === 'question' ? questionCard(t, c) : permissionCard(t, c);
    view.cards.set(c.id, el);
    view.cardBox.append(el);
  }
}

function drawDiff(t, f, box) {
  if (f.binary) return void box.replaceChildren(h('p', { class: 'hint' }, 'This is not a text file, so its change cannot be shown.'));
  call(`tasks/${t.id}/patch?path=${encodeURIComponent(f.path)}`).then(({ patch, cut }) => {
    const sign = { added: '+', removed: '−' };
    const all = rows(patch);
    box.replaceChildren(
      all.length ? h('table', { class: 'diff' }, h('tbody', {}, all.map((r) => h('tr', { class: r.kind }, h('td', { class: 'n' }, r.a ?? ''), h('td', { class: 'n' }, r.b ?? ''), h('td', { class: 's' }, sign[r.kind] ?? ''), h('td', { class: 't' }, r.text ?? ''))))) : h('p', { class: 'hint' }, f.status === 'A' ? 'A new, empty file.' : 'Only its permissions changed, or it is empty.'),
      cut ? h('p', { class: 'hint' }, 'The rest of this change is too long to show here. Choose this file only if you have read it in the copy.') : '');
  }).catch((e) => box.replaceChildren(h('p', { class: 'problem' }, e.message)));
}

function drawReview(t) {
  const key = JSON.stringify([t.tree, t.base, t.approval?.at, running(t), t.files?.length]);
  if (view.reviewKey === key) return;
  view.reviewKey = key;
  if (running(t) || (!t.files?.length && !t.approval)) return void view.review.replaceChildren();
  const problem = problemLine();
  const undo = t.approval && h('button', { type: 'button', onclick: (e) => act(e.currentTarget, problem, () => call(`tasks/${t.id}/undo`, {})) }, 'Undo the approval');
  if (!t.files.length) return void view.review.replaceChildren(h('div', { class: 'review' }, h('h3', {}, 'Approved. The changes are in your project.'), h('p', { class: 'hint' }, 'Nothing was committed. You can still take the changes back.'), h('div', { class: 'row' }, undo), problem));

  const chosen = new Set(t.files.filter((f) => !f.skipped && !f.binary && !f.odd).map((f) => f.path)); // what cannot be shown, or looks wrong, is the person's to choose
  const go = h('button', { type: 'button', class: 'primary', onclick: (e) => act(e.currentTarget, problem, async () => {
    const r = await call(`tasks/${t.id}/approve`, { paths: [...chosen], tree: t.tree });
    if (r.conflicts) throw new Error(`Nothing was approved. ${r.conflicts.map((c) => `${c.path}: ${c.why}`).join(' ')} Leave out ${r.conflicts.length === 1 ? 'that file' : 'those files'}, or ask the agent to start from your version.`);
  }) });
  const label = () => {
    go.textContent = `Put ${count(chosen.size, 'file', 'files')} into the project`;
    go.disabled = chosen.size === 0;
  };
  label();
  const flags = new Map();
  const list = h('ul', { class: 'files' }, t.files.map((f, i) => {
    const box = h('div', { id: `diff-${i}`, hidden: true });
    const flag = h('span', { class: 'flag' }, f.note ?? '');
    flags.set(f.path, flag);
    const toggle = h('button', { type: 'button', 'aria-expanded': 'false', 'aria-controls': `diff-${i}`, onclick: () => {
      box.hidden = !box.hidden;
      toggle.setAttribute('aria-expanded', String(!box.hidden));
      if (!box.hidden && !box.childNodes.length) drawDiff(t, f, box);
    } }, h('span', { class: 'path' }, plain(f.path)), h('span', { class: 'count' }, { A: 'new', D: 'deleted', M: 'changed' }[f.status] ?? 'changed', f.binary ? '' : `, +${f.added} −${f.removed}`), flag);
    const pick = h('input', { type: 'checkbox', checked: chosen.has(f.path), disabled: f.skipped, 'aria-label': `Include ${f.path}`, onchange: (e) => {
      if (e.currentTarget.checked) chosen.add(f.path);
      else chosen.delete(f.path);
      label();
    } });
    if (t.files.length <= 3 && f.added + f.removed < 200) queueMicrotask(() => toggle.click());
    return h('li', {}, h('div', { class: 'file' }, pick, toggle), box);
  }));
  view.review.replaceChildren(h('div', { class: 'review' },
    h('h3', {}, t.approval ? 'More changes to review' : 'Review the changes'),
    h('p', { class: 'hint' }, 'Your project has not changed. Untick what you do not want.'),
    list, h('div', { class: 'actions' }, problem, h('div', { class: 'row' }, go, undo))));
  call(`tasks/${t.id}/conflicts`).then(({ conflicts }) => {
    for (const c of conflicts) if (flags.get(c.path)) flags.get(c.path).textContent = c.why;
  }).catch(() => {});
}

function drawTask(t) {
  view.title.textContent = t.title;
  view.stop.hidden = !running(t);
  view.remove.hidden = running(t);
  view.cost.textContent = t.cost ? `About $${t.cost.toFixed(2)} used` : '';
  drawCards(t);
  view.state.textContent = running(t) && !t.cards.length ? stateText(t) : '';
  view.state.hidden = !view.state.textContent;
  view.problem.textContent = t.problem ?? '';
  drawReview(t);
  view.reply.hidden = running(t);
}

async function openTask(id) {
  const t = tasks.get(id);
  const problem = problemLine();
  const mine = { id, log: h('ol', { class: 'log' }), cardBox: h('div'), cards: new Map(), review: h('div'), title: h('h2'), cost: h('p', { class: 'hint' }), state: h('p', { class: 'hint busy', role: 'status' }), problem: h('p', { class: 'problem' }), early: [] };
  view = mine;
  mine.stop = h('button', { type: 'button', onclick: (e) => act(e.currentTarget, mine.problem, () => call(`tasks/${id}/stop`, {})) }, 'Stop');
  mine.remove = h('button', { type: 'button', class: 'quiet', onclick: () => {
    const d = $('confirm');
    d.returnValue = '';
    d.onclose = () => d.returnValue === 'delete' && act(mine.remove, mine.problem, () => call(`tasks/${id}/remove`, {}));
    d.showModal();
  } }, 'Delete task');
  const text = h('textarea', { id: 'reply', required: true });
  const go = h('button', { type: 'submit' }, 'Send');
  mine.reply = h('form', { class: 'reply', onsubmit: (e) => {
    e.preventDefault();
    act(go, problem, async () => {
      await call(`tasks/${id}/reply`, { text: text.value });
      text.value = '';
    });
  } }, h('div', { class: 'field' }, h('label', { htmlFor: 'reply' }, 'Ask for a change, or go on'), text), problem, h('div', { class: 'row' }, go));
  $('sheet').replaceChildren(
    h('div', { class: 'top' }, h('div', {}, mine.title, h('p', { class: 'path' }, t.project), mine.cost), h('div', { class: 'row' }, mine.stop, mine.remove)),
    mine.log, mine.state, mine.cardBox, mine.problem, mine.review, mine.reply);
  drawTask(t);
  drawList();
  const { entries } = await call(`tasks/${id}/log`).catch((e) => ({ entries: [{ kind: 'note', text: e.message }] }));
  if (view !== mine) return;
  // Entries that arrived while the log was on its way are at its end already, or come after it.
  const last = entries.at(-1)?.at ?? 0;
  entries.forEach(addEntry);
  const known = new Set(entries.filter((e) => e.at === last).map((e) => JSON.stringify(e)));
  for (const e of mine.early) if (e.at > last || (e.at === last && !known.has(JSON.stringify(e)))) addEntry(e);
  mine.early = null;
}

function route() {
  const id = location.hash.slice(1);
  if (tasks.has(id)) openTask(id);
  else drawStart();
}

// ---------- Live ----------

function tell(before, t) {
  const newCard = t.cards.length > (before?.cards.length ?? 0);
  const finished = before && running(before) && !running(t);
  if (!newCard && !finished) return;
  $('live').textContent = `${t.title}: ${stateText(t)}`;
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    const n = new Notification(t.title, { body: stateText(t), tag: t.id, icon: '/icon.svg' });
    n.onclick = () => {
      window.focus();
      location.hash = t.id;
    };
  }
}

const drawNotify = () => { $('notify').hidden = !('Notification' in window) || Notification.permission !== 'default'; };
$('notify').onclick = () => Notification.requestPermission().then(drawNotify);
$('new').onclick = () => {
  if (location.hash.slice(1)) location.hash = '';
  else drawStart();
};
addEventListener('hashchange', route);
addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() !== 'n' || e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input, textarea, dialog')) return;
  e.preventDefault();
  $('new').click();
});

async function load() {
  const s = await call('state');
  startFolder = s.startFolder;
  demo = s.demo;
  tasks.clear();
  for (const t of s.tasks) tasks.set(t.id, t);
  drawNotify();
}

const live = new EventSource(`/api/events?key=${key}`);
let lost = false;
live.addEventListener('hello', async () => {
  $('offline').hidden = true;
  if (!lost) return;
  lost = false;
  await load();
  route();
});
live.addEventListener('error', () => {
  lost = true;
  $('offline').hidden = false;
});
live.addEventListener('task', (e) => {
  const t = JSON.parse(e.data);
  tell(tasks.get(t.id), t);
  tasks.set(t.id, t);
  drawList();
  if (view?.id === t.id) drawTask(t);
});
live.addEventListener('entry', (e) => {
  const { id, entry } = JSON.parse(e.data);
  if (view?.id !== id) return;
  if (view.early) view.early.push(entry);
  else addEntry(entry);
});
live.addEventListener('gone', (e) => {
  const { id } = JSON.parse(e.data);
  tasks.delete(id);
  if (view?.id === id) location.hash = '';
  drawList();
});

load().then(route, (e) => $('sheet').replaceChildren(h('p', { class: 'problem' }, e.message)));
