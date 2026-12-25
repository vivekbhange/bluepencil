// A scripted agent: shows every part of Bluepencil without an account or any cost. Its steps go through the same gate
// as a real agent's, and its edits are real edits of the copy.

import fs from 'node:fs';
import path from 'node:path';

const pause = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
});

export const SAMPLE = {
  'package.json': '{\n  "name": "tip-calculator",\n  "type": "module",\n  "scripts": { "test": "node --test" }\n}\n',
  'README.md': '# Tip calculator\n\nSplits a restaurant bill between friends.\n',
  'src/split.js': "/** What each person pays, tip included. */\nexport function split(total, people, tipPercent = 10) {\n  const withTip = total + total * (tipPercent / 100);\n  return withTip / people;\n}\n",
  'src/split.test.js': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { split } from './split.js';\n\ntest('splits evenly', () => {\n  assert.equal(split(100, 2, 10), 55);\n});\n",
  '.env': 'PAYMENT_KEY=demo-only-not-a-real-key\n',
};

export async function run({ root, prompt, session, signal, gate, ask, emit, speed = 1 }) {
  const wait = (ms) => pause(ms * speed, signal);
  const use = async (tool, input, work) => {
    if (signal.aborted) return false;
    const d = await gate(tool, input, signal);
    if (d.ok && work && !signal.aborted) work();
    await wait(500);
    return d.ok;
  };
  const file = (p) => path.join(root, p);
  const done = (text) => (signal.aborted ? { ok: false, stopped: true, session: 'demo' } : { ok: true, text, session: 'demo', cost: 0 });

  if (session) {
    emit({ kind: 'says', text: `This is the demo, so I only pretend to work on “${prompt.slice(0, 80)}”.` });
    await use('Edit', { file_path: file('README.md') }, () => fs.appendFileSync(file('README.md'), `\n## Notes\n\n- ${prompt.replace(/\s+/g, ' ').slice(0, 200)}\n`));
    return done('I added your message to the notes in the README.');
  }
  emit({ kind: 'says', text: 'I will look at how the bill is split first.' });
  await wait(600);
  await use('Glob', { pattern: 'src/**/*.js' });
  await use('Read', { file_path: file('src/split.js') });
  await use('Bash', { command: 'ls -la src' });
  emit({ kind: 'says', text: 'Two problems: amounts are not rounded to cents, and zero people gives Infinity.' });
  const answers = await ask([{ question: 'When a bill does not divide evenly, who pays the extra cent?', header: 'Extra cent', multiSelect: false, options: [{ label: 'Round up for everyone', description: 'Simple. The table pays up to a few cents more.' }, { label: 'First person pays it', description: 'The total stays exact, but amounts differ.' }] }], signal);
  const up = !Object.values(answers ?? {}).join().startsWith('First');
  await use('Edit', { file_path: file('src/split.js') }, () => fs.writeFileSync(file('src/split.js'), up
    ? "/** What each person pays, tip included, rounded up to the cent. */\nexport function split(total, people, tipPercent = 10) {\n  if (!Number.isInteger(people) || people < 1) throw new RangeError('At least one person has to pay.');\n  const cents = Math.round(total * (100 + tipPercent));\n  return Math.ceil(cents / people) / 100;\n}\n"
    : "/** What each person pays, tip included. The first one pays the extra cents. */\nexport function split(total, people, tipPercent = 10) {\n  if (!Number.isInteger(people) || people < 1) throw new RangeError('At least one person has to pay.');\n  const cents = Math.round(total * (100 + tipPercent));\n  const share = Math.floor(cents / people);\n  return Array.from({ length: people }, (_, i) => (i === 0 ? cents - share * (people - 1) : share) / 100);\n}\n"));
  await use('Edit', { file_path: file('src/split.test.js') }, () => {
    const add = up ? "\ntest('rounds up to the cent', () => {\n  assert.equal(split(100, 3, 0), 33.34);\n});\n" : "\ntest('the first person pays the extra cent', () => {\n  assert.deepEqual(split(100, 3, 0), [33.34, 33.33, 33.33]);\n});\n";
    fs.writeFileSync(file('src/split.test.js'), (up ? SAMPLE['src/split.test.js'] : SAMPLE['src/split.test.js'].replace('split(100, 2, 10), 55', 'split(100, 2, 10)[0], 55')) + add);
  });
  await use('Write', { file_path: path.join(root, '..', '..', 'shortcut.txt') });
  const tested = await use('Bash', { command: 'npm test' });
  return done(`The split is now exact to the cent, and a table of zero people gives a clear error.\n\nChanged: src/split.js, and a new case in src/split.test.js.\n${tested ? 'The demo does not really run the tests.' : 'You did not want the tests to run, so this is untested.'}`);
}
