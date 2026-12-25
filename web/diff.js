// A unified diff as rows, and what in it could fool the eye. Pure: the server and the tests use it too.

const code = (c) => `⟦U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}⟧`;

/** Invisible, or turning the text around it. The joiners that belong to an emoji are not meant. */
const HIDDEN = /(?![\t\n])(?!(?<=\p{Extended_Pictographic})\uFE0F)(?!(?<=\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]?)\u200D(?=\p{Extended_Pictographic}))[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\uFFFC]/gu;
/** Spaces that are not the ordinary one: a program reads them differently. */
const SPACES = /(?! )\p{Zs}/gu;
/** Letters of other alphabets that look like Latin ones. Only named inside a word that has Latin letters too. */
const TWINS = /[\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Coptic}ΑΒΕΖΗΙΚΜΝΟΡΤΥΧονϲϳ]/gu;
const mixed = (word) => /\p{Script=Latin}/u.test(word) && word.search(TWINS) >= 0;
const WORD = /[\p{L}\p{M}\p{N}_$]+/gu;

/** The text with everything named that a person could not see: the review shows what is really there. */
export const plain = (s) => String(s).replace(WORD, (w) => (mixed(w) ? w.replace(TWINS, code) : w)).replace(HIDDEN, code).replace(SPACES, code);

/** Why this text needs a second look, or null. */
export function oddity(s) {
  if (s.search(HIDDEN) >= 0) return 'Has hidden characters';
  if ((s.match(WORD) ?? []).some(mixed)) return 'Has words with look-alike letters from another alphabet';
  return null;
}

export function rows(patch) {
  const out = [];
  let a = 0;
  let b = 0;
  const lines = patch.split('\n');
  const whole = lines.at(-1) === '';
  if (whole) lines.pop();
  // Windows line ends are only worth showing when not every line has one: then they may be the change.
  const ended = lines.filter((l, i) => /^[-+ ]/.test(l) && !lines[i + 1]?.startsWith('\\') && (whole || i < lines.length - 1));
  const windows = ended.every((l) => l.endsWith('\r'));
  for (const line of lines) {
    const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    const text = plain(windows ? line.slice(1).replace(/\r$/, '') : line.slice(1));
    if (head) {
      a = Number(head[1]);
      b = Number(head[2]);
      out.push({ kind: 'gap' });
    } else if (line[0] === '+') out.push({ kind: 'added', b: b++, text });
    else if (line[0] === '-') out.push({ kind: 'removed', a: a++, text });
    else if (line[0] === ' ') out.push({ kind: 'same', a: a++, b: b++, text });
    else if (line[0] === '\\') out.push({ kind: 'note', text: 'No line break at the end of the file' });
  }
  return out;
}
