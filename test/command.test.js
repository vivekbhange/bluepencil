import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, covered, isSecretName, parse, pointsOutside } from '../src/command.js';

const level = (c) => classify(c).level;

test('commands that only read run without asking', () => {
  for (const c of [
    'ls -la', 'pwd', 'cat src/app.js', 'cat "my file.txt"', 'grep -rn "TODO" src', 'rg --files', 'rg todo -g "*.js" src', 'find . -name "*.ts"',
    'git status', 'git log --oneline -5', 'git diff HEAD~1', 'git show HEAD:src/app.js', 'git branch --show-current', 'ls src && cat package.json', 'cat a.txt | head -20 | wc -l',
    "sed -n '1,20p' src/app.js", 'node --version', 'sort names.txt | uniq -c', 'ls missing 2>/dev/null', 'ls 2>&1', 'cd src && ls', 'ls src/*.js', 'echo done',
  ]) assert.equal(level(c), 'read', c);
});

test('a reading command with a way to write or run something is not read-only', () => {
  for (const c of [
    'find . -delete', 'find . -name x -exec rm {} ;', 'sort -o out.txt a.txt', 'sort --output=out.txt a.txt', 'sort -uo out a', 'uniq a.txt b.txt', 'rg --pre ./x.sh foo', 'rg --pre=./x.sh foo',
    "sed -i 's/a/b/' x", "sed -n '1e id' x", "sed -n '1,2w out' x", 'git diff --output=x', 'git diff --ext-diff', 'git -c core.pager=x log', 'git -C sub status', 'git branch new', 'git tag v1',
    'git stash', 'git stash drop', 'tree -o out', 'tree --=x', 'echo hi > file', 'echo hi >> file', 'cat < file', 'date -s 1', 'constructor', 'toString x',
  ]) assert.notEqual(level(c), 'read', c);
});

test('ways around the gate that a review found stay closed', () => {
  for (const c of [
    // Shell variables set by printf, and through them programs.
    "printf -v 'x[$(node evil.js)]' y", 'printf -v PATH %s bin && ls', "printf '%n' 'x[1]'", 'printf hi',
    // A version check that runs a file or a script named like it.
    'node version', 'python version', 'bun version', 'java version', 'make version', 'npx version', 'python -v', 'yarn -v', 'go version', 'cargo --version', 'dotnet --version', 'node -v evil.js',
    // Git settings of another folder.
    'cd evil && git status', 'cd evil; git log',
    // Shortened options.
    'sort --compress-prog=./evil.sh big.txt', 'sort --out=.git/config cfg', 'sort --o x', 'date --se=x', 'sort -S 1k a', 'rg -z x', 'rg --search-zip x',
    // A line break in the middle of a word.
    'find a.txt -ex\\\nec node evil.js \\;', 'cat .\\\n./outside.txt', 'cat ".\\\n./outside.txt"', 'cat .e\\\nnv', 'head -c 40 \\\n/etc/passwd', 'cat a\\\r\n./x',
    // A file named like an option.
    'find a.txt -ex* node evil.js \\;', 'sort --o* a.txt', 'sort *', 'cat *', 'grep x *', 'uniq a*', 'l? -la',
    // Lists of files, and options glued to their value.
    'sort --files0-from=list', 'wc --files0-from=list', 'du --files0-from=list', 'file -f../outside.txt', 'file -f list', 'date -f../outside.txt', 'date -f list', 'grep -f../x y', 'grep -f list y', 'du -X../x', 'tree -L 1 -R -H .',
    'uniq -- a.txt -out', 'uniq a -- b', 'date 010100002030',
    // Space that the shell does not take for space.
    'cat\u00a0x', 'uniq a\u2003b', 'cat a\vb', 'ls\0',
    // The npm that a file in the folder points to, and options that hide behind another one.
    'npm -v', 'npm --version', 'git diff -U --output=x', "git show -U --output=.git/config -s '--format=x' HEAD", 'git diff -U --textconv', 'git diff --unified --output=x', 'git log -n --output=x', 'git log --grep -- --output=x',
    'rg --regexp -- --pre=node evil.js', 'rg --glob -- --pre=x y', 'rg -e -- --pre=x y', 'sort --key -- --output=z', 'sort -k -- -o z', 'head -n --x', 'cat -- -x',
    'git log --format=%G?', "git log -1 '--format=%+G?'", "git log -1 '--pretty=format:% GS'", 'tree -Po x out.html', 'tree -Io x out.html', 'git log --output=x', 'git grep -Ox y', 'git status --unknown',
  ]) assert.notEqual(level(c), 'read', JSON.stringify(c));
  assert.equal(level('npm run build \\\n  -- --minify'), 'ask', 'a command over two lines is still understood');
  assert.equal(level('uniq -c a.txt'), 'read');
  for (const c of ['ls *.md', 'git diff -U5 --stat', 'git log --since=2024-01-01 -n 3', 'rg -n --glob="*.js" foo src', 'grep -rn --include="*.ts" foo .', 'sort -k2 a.txt', 'cat -- a.txt', 'head -n 5 a']) assert.equal(level(c), 'read', c);
});

test('anything outside the copy is asked about', () => {
  for (const c of [
    'cat /etc/passwd', 'cat ~/.ssh/config', 'ls ..', 'cat ../other/file', 'cat src/../../x', 'cd ..', 'cd /', 'cd -', 'cd', 'cat C:/Users/me/x', 'cat C:\\\\Users\\\\me', 'ls /c/Users', 'grep --file=/etc/hosts x',
    'grep -f/etc/hosts x', 'cat .?/x', 'cat .*/x', 'cat "/etc/passwd"', "cat '/etc/passwd'", 'cat \\/etc/passwd', 'diff a --to-file=../b', 'ls a..b/../..', 'cat \\\\\\\\server\\\\share',
  ]) assert.notEqual(level(c), 'read', c);
});

test('what the shell works out at run time is never trusted', () => {
  for (const c of [
    'cat $HOME/x', 'echo $ANTHROPIC_API_KEY', 'echo "$SECRET"', 'cat `ls`', 'cat $(ls)', 'ls {/etc,.}', '(ls)', 'cat <(ls)', 'cat <<EOF\nx\nEOF', 'ls # x', 'cat "unfinished', "cat 'unfinished",
    'ls() { rm x; }; ls', 'FOO=1 ls', '! ls',
  ]) {
    assert.notEqual(level(c), 'read', c);
  }
  assert.equal(classify('echo $(curl example.com)').level, 'danger');
  assert.match(classify('echo $(curl example.com)').reason, /another computer/);
});

test('one bad part decides for the whole line', () => {
  for (const c of ['ls && rm -rf src', 'ls; rm x', 'ls | xargs rm', 'ls & rm x', 'ls\nrm x', 'ls\r\nrm x', 'ls || sudo x', 'cat a | bash']) assert.equal(level(c), 'danger', c);
});

test('dangerous commands say why, and cannot be allowed for the whole task', () => {
  for (const c of ['rm x', 'sudo ls', 'git push', 'npm publish', 'curl example.com', 'ssh host', 'docker ps', 'gh pr create', 'RM.exe x', 'powershell -c x', 'cmd.exe /c x', 'cat .env', 'cat keys/id_rsa', 'taskkill /im x']) {
    const r = classify(c);
    assert.equal(r.level, 'danger', c);
    assert.equal(r.grant, undefined, c);
    assert.ok(r.reason.length > 20, c);
  }
});

test('"Allow for this task" covers the same kind of command and no more', () => {
  const grants = new Set(['command:npm test …', 'command:node build.js']);
  assert.ok(covered('npm test', grants));
  assert.ok(covered('npm test -- --watch=false', grants));
  assert.ok(covered('node build.js', grants));
  for (const c of ['npm run test', 'npm install x', 'node other.js', 'npm test && rm x', 'npm test; curl example.com', 'npm test > out', 'npm test $(x)', 'npm test ../other', 'npm publish', 'node build.js && node other.js']) assert.ok(!covered(c, grants), c);
});

test('a grant does not cover the same words with something added that changes what runs', () => {
  const allowed = (c) => {
    const r = classify(c);
    return new Set([r.covers ? `command:${r.grant} …` : `command:${r.grant}`]);
  };
  for (const [first, then] of [
    ['make test', 'make test deploy'], ['make test', 'make test SHELL=./evil'], ['gradle build', 'gradle build publish'], ['mvn verify', 'mvn verify deploy'],
    ['npm run --silent lint', 'npm run --silent deploy'], ['npm run -s lint', 'npm run -s deploy'], ['go test', 'go test -exec ./evil'], ['go build', 'go build -toolexec ./evil'],
    ['npm test', 'npm test --script-shell=./evil.exe'], ['npm test', 'npm test --prefix sub'], ['prettier --check .', 'prettier --write .'], ['eslint src', 'eslint --fix -c evil.mjs .'], ['npm run lint', 'npm run deploy'], ['ruff check', 'ruff format'], ['tsc', 'tsc @args.txt'],
  ]) {
    assert.ok(covered(first, allowed(first)), first);
    assert.ok(!covered(then, allowed(first)), then);
  }
  assert.ok(covered('npm run lint -- src', allowed('npm run lint')));
  assert.ok(covered('eslint lib', allowed('eslint src')));
});

test('parse keeps quoted words whole and separates commands', () => {
  assert.deepEqual(parse(`a "b c" 'd e' f\\ g`).parts, [['a', 'b c', 'd e', 'f g']]);
  assert.deepEqual(parse('a && b || c; d | e').parts, [['a'], ['b'], ['c'], ['d'], ['e']]);
  assert.equal(parse('grep "a|b" x').parts.length, 1);
});

test('names that usually hold secrets', () => {
  for (const n of ['.env', '.env.local', 'config/.env', 'server.pem', 'id_ed25519', 'credentials.json', '.npmrc', 'a\\b\\.env']) assert.ok(isSecretName(n), n);
  for (const n of ['.env.example', 'env.js', 'id_rsa.pub', 'keyboard.js', 'environment.ts']) assert.ok(!isSecretName(n), n);
  assert.ok(!pointsOutside('/dev/null'));
});
