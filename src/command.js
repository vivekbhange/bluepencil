// Reads a shell command and says how much attention it needs. Pure: no files, no processes.
//
//   read    only looks at files inside the copy: runs without asking
//   ask     the person decides; `grant` is what "Allow for this task" would cover
//   danger  the person decides each time, there is no "for this task"
//
// The rule behind every line here: when in doubt, ask. A command this file does not fully understand is never `read`.

const OPERATORS = ['&&', '||', '|&', ';', '|', '&', '\n'];

/**
 * Splits a command into its simple commands. `complex` is set when the shell would work something out at run time
 * (variables, substitution, subshells, braces, comments, here-documents), so the words here are not what would run.
 * `globs` has, for each word, the place of its first unquoted wildcard, or -1.
 */
export function parse(command) {
  const parts = [];
  const globs = [];
  let words = [];
  let marks = [];
  let glob = -1;
  let word = '';
  let started = false; // a word is open, also an empty quoted one
  let complex = false;
  let redirect = false;
  let i = 0;
  const endWord = () => {
    if (started) {
      words.push(word);
      marks.push(glob);
    }
    glob = -1;
    word = '';
    started = false;
  };
  const endPart = () => {
    endWord();
    if (words.length) {
      parts.push(words);
      globs.push(marks);
    }
    words = [];
    marks = [];
  };
  const src = command;
  // Only space, tab and line feed separate words in the shell. Anything else that looks like space is there to mislead.
  if (/[\0-\x08\x0b-\x1f\x7f]|[^\S \t\n]/.test(src)) complex = true;
  while (i < src.length) {
    const c = src[i];
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return { parts: [], globs: [], complex: true, redirect };
      word += src.slice(i + 1, end);
      started = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      started = true;
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '$' || src[i] === '`') complex = true;
        if (src[i] === '\\' && src[i + 1] === '\n') {
          i += 2; // the shell joins the two lines
          continue;
        }
        if (src[i] === '\\' && '"\\$`'.includes(src[i + 1])) i++;
        word += src[i++] ?? '';
      }
      if (i >= src.length) return { parts: [], globs: [], complex: true, redirect };
      i++;
      continue;
    }
    if (c === '\\' && src[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (c === '\\') {
      word += src[i + 1] ?? '';
      started = true;
      i += 2;
      continue;
    }
    if (c === '>' || c === '<') {
      // Throwing output away, or joining the two outputs, writes nothing.
      const harmless = /^(?:>>?\s*\/dev\/null|>&[12])(?=$|[\s;|&])/.exec(src.slice(i));
      if (harmless && (!started || /^[12]$/.test(word))) {
        word = '';
        started = false;
        i += harmless[0].length;
        continue;
      }
      redirect = true;
      if (src[i + 1] === '<' || src[i + 1] === '(') complex = true;
      endWord();
      i++;
      continue;
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (op) {
      endPart();
      i += op.length;
      continue;
    }
    if (/\s/.test(c)) {
      endWord();
      i++;
      continue;
    }
    if ('$`(){}'.includes(c) || (c === '#' && !started) || (c === '!' && !started)) complex = true;
    if ('*?['.includes(c) && glob < 0) glob = word.length;
    word += c;
    started = true;
    i++;
  }
  endPart();
  return { parts, globs, complex, redirect };
}

/** A word that names something outside the copy, or might: absolute, home, a drive, a parent folder. */
export function pointsOutside(word) {
  if (word === '/dev/null') return false;
  if (/(^|[=:,]|^-[A-Za-z]+)(\/|~|\\|[A-Za-z]:)/.test(word)) return true;
  const steps = word.split(/[\\/=]/);
  if (steps.includes('..') || /^-[A-Za-z0-9]+\.\.([\\/]|$)/.test(word)) return true;
  // `.?` and `.*` can match the parent folder.
  return steps.some((s) => s.startsWith('.') && /[*?[]/.test(s));
}

const SECRET = /^(\.env(\..+)?|\.envrc|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|pfx|p12|kdbx|keystore|jks)|credentials(\.json)?|secrets?\.(json|ya?ml|toml|env)|service-account.*\.json)$/i;
/** A file name that usually holds keys or passwords. Examples and templates do not count. */
export function isSecretName(name) {
  const base = name.split(/[\\/:=]/).pop() ?? '';
  return SECRET.test(base) && !/\.(example|sample|template|dist|pub)$/i.test(base);
}

/**
 * A check of a command's arguments against the options that are known to only read. An option that is not listed here is
 * asked about, however harmless it may be: this list can be too short, never too long.
 *   flags   short options without a value; `values`: short options with one (`-n5` or `-n 5`)
 *   long    long options, exactly as written (GNU tools also accept shortened ones: those are asked about).
 *           One that needs a value ends in `=` here and has to be written `--name=value`.
 * What follows an option is never skipped when it looks like an option itself, not even after `--`: the program may
 * read the line differently than this check does.
 * Returns the operands, or null when something is not on the list.
 */
function check(args, { flags = '', values = '', long = '', number = false }) {
  const names = long.split(' ').filter(Boolean);
  const operands = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      const rest = args.slice(i + 1);
      return rest.some((r) => r.startsWith('-')) ? null : [...operands, ...rest];
    }
    if (a === '-' || !a.startsWith('-')) operands.push(a);
    else if (a.startsWith('--')) {
      const [name, value] = a.slice(2).split(/=(.*)/s);
      if (!names.includes(name) && !(value !== undefined && names.includes(`${name}=`))) return null;
    } else if (!(number && /^-\d+$/.test(a)) && !(number && /^-U\d+$/.test(a))) {
      for (let j = 1; j < a.length; j++) {
        if (values.includes(a[j])) {
          if (j === a.length - 1 && (++i >= args.length || args[i].startsWith('-'))) return null;
          break;
        }
        if (!flags.includes(a[j])) return null;
      }
    }
  }
  return operands;
}
const only = (spec, operands = () => true) => (args) => {
  const o = check(args, spec);
  return o !== null && operands(o);
};

const GREP = only({ flags: 'inrRlLcvwxoHhEFPqsabI', values: 'eABCm', number: true, long: 'include= exclude= exclude-dir= color count ignore-case line-number recursive files-with-matches files-without-match context= after-context= before-context= max-count= only-matching word-regexp line-regexp invert-match extended-regexp fixed-strings perl-regexp regexp= no-messages with-filename no-filename' });
const FIND = new Set('-name -iname -path -ipath -wholename -type -maxdepth -mindepth -not -o -or -a -and -size -mtime -mmin -newer -empty -print -print0 -prune -regex -iregex -ls'.split(' '));

/** Commands that only read, each with a check of its arguments. */
const READERS = {
  ls: only({ flags: 'aAlhrtRSs1dFpiGgoncmxUXkvLHB', long: 'all almost-all human-readable recursive reverse size directory classify color sort= time=' }),
  pwd: only({ flags: 'LP' }, (o) => !o.length),
  cat: only({ flags: 'nbsAETetuv', long: 'number number-nonblank squeeze-blank show-all' }),
  head: only({ flags: 'qv', values: 'nc', number: true, long: 'lines= bytes= quiet verbose' }),
  tail: only({ flags: 'qv', values: 'nc', number: true, long: 'lines= bytes= quiet verbose' }),
  wc: only({ flags: 'lwcmL', long: 'lines words bytes chars max-line-length' }),
  stat: only({ flags: 'Lt', values: 'c', long: 'format= terse' }),
  basename: only({ flags: 'a', values: 's' }),
  dirname: only({}),
  du: only({ flags: 'sahckmbx', values: 'd', long: 'summarize human-readable max-depth= all total' }),
  df: only({ flags: 'hkTm' }),
  // Not printf: its -v and %n can set shell variables, and through them run something.
  echo: () => true,
  true: (args) => !args.length,
  false: (args) => !args.length,
  cut: only({ flags: 's', values: 'dfcb', long: 'delimiter= fields= characters= bytes= only-delimited' }),
  tr: only({ flags: 'cdsCt' }),
  nl: only({ values: 'bwsn' }),
  cmp: only({ flags: 'sbl' }),
  comm: only({ flags: '123i' }),
  diff: only({ flags: 'uqrNwbBiycsae', number: true, long: 'brief recursive unified= ignore-all-space ignore-blank-lines ignore-case color side-by-side new-file' }),
  which: only({ flags: 'a' }),
  grep: GREP,
  egrep: GREP,
  fgrep: GREP,
  file: only({ flags: 'bi', long: 'brief mime mime-type' }),
  tree: only({ flags: 'adfispughDrtCAS' }),
  date: (args) => args.every((a) => a.startsWith('+') || ['-u', '--utc', '-R', '-I'].includes(a)),
  sort: only({ flags: 'nrufbghVMcCszdi', values: 'kt', long: 'numeric-sort reverse unique key= field-separator= human-numeric-sort version-sort ignore-case' }),
  uniq: only({ flags: 'cduiD', values: 'fsw', long: 'count repeated unique ignore-case' }, (o) => o.length <= 1), // the second one is written
  rg: only({ flags: 'inlcvwxoHNFSsULuaPp.', values: 'egtTABCmMr', long: 'files hidden no-ignore type= type-not= glob= iglob= line-number no-line-number ignore-case files-with-matches files-without-match count context= after-context= before-context= max-count= max-depth= no-heading heading color multiline word-regexp fixed-strings smart-case only-matching type-list sort= json stats no-messages pcre2 trim vimgrep column regexp= invert-match' }),
  find: (args) => args.every((a) => !a.startsWith('-') || FIND.has(a) || /^-\d+$/.test(a)),
  sed: (args) => args[0] === '-n' && /^\d+(,(\d+|\$))?p$/.test(args[1] ?? '') && args.slice(2).every((a) => !a.startsWith('-')),
  cd: (args) => args.length === 1 && !args[0].startsWith('-'),
  node: (args) => args.length === 1 && /^(-v|--version)$/.test(args[0]),
  // Not npm: on Windows it starts the npm that a settings file in the folder points to, even for its version.
  python: (args) => args.length === 1 && /^(-V|--version)$/.test(args[0]),
  python3: (args) => args.length === 1 && /^(-V|--version)$/.test(args[0]),
  git: (args) => (args.length === 1 && args[0] === '--version') || gitReads(args),
};

const SHOWS = 'stat shortstat numstat name-only name-status format= pretty= oneline abbrev-commit date= color no-color decorate no-patch';
const GIT_READS = {
  status: only({ flags: 'sbu', long: 'short branch porcelain untracked-files ignored' }),
  log: only({ flags: 'ps', values: 'nSGL', number: true, long: `${SHOWS} patch graph all author= since= until= after= before= grep= reverse follow no-merges merges max-count= unified=` }),
  show: only({ flags: 'psw', number: true, long: `${SHOWS} patch unified=` }),
  diff: only({ flags: 'pwb', number: true, long: `${SHOWS} patch cached staged unified= word-diff check ignore-all-space merge-base` }),
  blame: only({ flags: 'wse', values: 'L', long: 'date=' }),
  shortlog: only({ flags: 'sne', long: 'summary numbered email all no-merges' }),
  describe: only({ long: 'tags always abbrev dirty all' }),
  'rev-parse': only({ long: 'abbrev-ref short show-toplevel show-prefix verify is-inside-work-tree' }),
  'ls-files': only({ flags: 'cdmo', long: 'cached deleted modified others exclude-standard' }),
  branch: only({ flags: 'arv', long: 'all remotes list show-current verbose' }, (o) => !o.length),
  tag: only({ flags: 'l', long: 'list' }, (o) => !o.length),
  remote: only({ flags: 'v' }, (o) => !o.length),
  stash: (args) => args.length === 1 && args[0] === 'list',
};
function gitReads([sub, ...args]) {
  // Not on the list: `git -c …` and `git -C …`. A %G in a format (also %+G) checks signatures with another program.
  return Object.hasOwn(GIT_READS, sub ?? '') && !args.some((a) => /%[-+ ]?G/.test(a)) && GIT_READS[sub](args);
}
/** Git commands that can print what files held in the past, also files that are not in the copy. */
const showsHistory = ([p, sub, ...args]) => p === 'git' && (['show', 'diff', 'blame'].includes(sub) || (sub === 'log' && args.some((a) => /^(-[a-z]*[pSGL]|--patch|-U|--unified)/.test(a))));

/** Unquoted wildcards become file names, and a file can be named like an option: they need a safe first letter. */
function wildcardsFit(words, globs) {
  if (globs.every((g) => g < 0)) return true;
  if (['uniq', 'cd', 'sed', 'date', 'git', 'basename'].includes(words[0])) return false;
  return globs.every((g, i) => g < 0 || (i > 0 && !words[i].startsWith('-') && (g > 0 || ['ls', 'echo'].includes(words[0]))));
}

const program = (words) => (words[0] ?? '').toLowerCase().replace(/\.(exe|cmd|bat)$/, '');

const RUNS_PROJECT = 'This runs code from the project, including code the agent just wrote. It runs as you, so it is not limited to the copy.';
const INSTALLS = 'This downloads packages from the internet, and their install scripts run as you.';

/**
 * Commands people run all the time while coding. `covers`: "Allow for this task" stands for the first words and what may
 * follow them, more words after `--` or plain file names. Without it, it stands for the exact command only.
 */
function known(words) {
  const p = program(words);
  const [, a = '', b = ''] = words;
  const script = (n) => ({ reason: RUNS_PROJECT, covers: words.length === n || words[n] === '--' ? n : undefined });
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(p)) {
    if (['install', 'i', 'ci', 'add'].includes(a) || (p === 'yarn' && !a)) return { reason: INSTALLS };
    if (['test', 't', 'start', 'build', 'lint'].includes(a)) return script(2);
    if (['run', 'run-script'].includes(a) && b && !b.startsWith('-')) return script(3);
  }
  if (['pip', 'pip3', 'poetry', 'uv', 'gem', 'composer', 'bundle'].includes(p)) return { reason: INSTALLS };
  if (['npx', 'pnpx', 'bunx', 'uvx'].includes(p)) return { reason: 'This may download a package from the internet and run it as you.' };
  if (['pytest', 'jest', 'vitest', 'mocha', 'eslint', 'prettier', 'tsc', 'mypy', 'phpunit', 'rspec'].includes(p)) return { reason: RUNS_PROJECT, covers: words.slice(1).every((w) => !/^[-@]/.test(w)) ? 1 : undefined };
  if (['cargo', 'go', 'dotnet', 'mvn', 'gradle', 'make', 'mix', 'node', 'python', 'python3', 'ruby', 'php', 'deno', 'java', 'ruff', 'npm', 'pnpm', 'yarn', 'bun'].includes(p)) return { reason: RUNS_PROJECT };
  return null;
}

const DANGERS = [
  [(w, p) => ['sudo', 'su', 'doas', 'runas'].includes(p), 'This asks for administrator rights.'],
  [(w, p) => ['rm', 'rmdir', 'del', 'erase', 'rd', 'shred', 'unlink'].includes(p), 'This deletes files. A command can delete outside the copy, and that cannot be undone here.'],
  [(w, p) => ['dd', 'mkfs', 'format', 'fdisk', 'diskpart', 'shutdown', 'reboot'].includes(p), 'This can damage or restart your computer.'],
  [(w, p) => ['reg', 'regedit', 'schtasks', 'sc', 'setx', 'crontab', 'systemctl', 'launchctl', 'netsh'].includes(p), 'This changes how your computer is set up.'],
  [(w, p) => ['kill', 'killall', 'pkill', 'taskkill'].includes(p), 'This stops programs running on your computer.'],
  [(w, p) => p === 'git' && ['push', 'remote', 'credential', 'config', 'send-email'].includes(w[1]), 'This can publish your code or change how Git works.'],
  [(w, p) => ['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'gem', 'twine', 'poetry'].includes(p) && ['publish', 'login', 'token', 'unpublish', 'upload'].includes(w[1]), 'This publishes a package or signs in as you.'],
  [(w, p) => ['curl', 'wget', 'nc', 'ncat', 'telnet', 'ftp', 'sftp', 'scp', 'ssh', 'rsync'].includes(p), 'This connects to another computer and can send your files there.'],
  [(w, p) => ['gh', 'glab', 'docker', 'podman', 'kubectl', 'helm', 'terraform', 'pulumi', 'aws', 'gcloud', 'az', 'vercel', 'netlify', 'wrangler', 'fly', 'heroku', 'supabase', 'firebase', 'psql', 'mysql', 'mongosh', 'redis-cli'].includes(p), 'This works on a real service or database with your sign-in, not on the copy.'],
  [(w, p) => ['sh', 'bash', 'zsh', 'dash', 'fish', 'cmd', 'powershell', 'pwsh', 'eval', 'exec', 'source', '.', 'xargs', 'env', 'wscript', 'cscript', 'mshta', 'rundll32', 'start', 'osascript'].includes(p), 'This starts another program or shell, so what really runs is hard to see from here.'],
];
const dangerOf = (words) => DANGERS.find(([test]) => test(words, program(words)))?.[1];

/** How much attention a shell command needs. */
export function classify(command) {
  const text = String(command ?? '').replace(/^[ \t\n]+|[ \t\n]+$/g, '');
  if (!text) return { level: 'ask', reason: 'The command is empty.' };
  const { parts, globs, complex, redirect } = parse(text);
  const danger = parts.map(dangerOf).find(Boolean);
  if (danger) return { level: 'danger', reason: danger };
  if (complex) {
    // The words are not final: look for the dangerous ones anywhere in the text, for the right warning.
    const hidden = text.split(/[^\w.-]+/).map((w) => dangerOf([w])).find(Boolean);
    return { level: 'danger', reason: hidden ?? 'Part of this command is only worked out when it runs, so it cannot be checked beforehand.' };
  }
  const words = parts.flat();
  if (words.some(isSecretName)) return { level: 'danger', reason: 'This touches a file that usually holds passwords or keys.' };
  const outside = parts.flatMap((p) => p.slice(1)).some(pointsOutside);
  const reads = (w, i) => Object.hasOwn(READERS, w[0]) && READERS[w[0]](w.slice(1)) && wildcardsFit(w, globs[i]);
  // Git takes its settings from the folder it runs in, so it has to be the copy's own.
  const gitElsewhere = parts.some((w) => w[0] === 'cd') && parts.some((w) => w[0] === 'git');
  if (!redirect && !outside && !gitElsewhere && parts.length && parts.every(reads)) return { level: 'read', reason: 'Only reads files in the copy.', git: parts.some((w) => w[0] === 'git'), history: parts.some(showsHistory) };
  if (outside) return { level: 'ask', reason: 'This names a place outside the copy.', grant: text };
  if (parts.length === 1 && !redirect) {
    const k = known(parts[0]);
    if (k) return { level: 'ask', reason: k.reason, grant: k.covers ? parts[0].slice(0, k.covers).join(' ') : text, covers: k.covers };
  }
  const first = parts.map(known).find(Boolean);
  return { level: 'ask', reason: first?.reason ?? (redirect ? 'This writes a file through the shell, where the copy is not enforced.' : 'This command is not on the list of commands that only read.'), grant: text };
}

/** Whether an earlier "Allow for this task" covers this command. */
export function covered(command, grants) {
  const text = String(command ?? '').trim();
  const c = classify(command);
  return c.level === 'ask' && Boolean(c.grant) && grants.has(c.covers ? `command:${c.grant} …` : `command:${text}`);
}
