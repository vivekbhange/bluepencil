// Runs git without a shell and hands back its bytes.
import { spawn } from 'node:child_process';

export class GitError extends Error {}

export function git(args, { cwd, env = {}, input, ok = [0], timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    // GIT_* variables of the terminal Bluepencil was started from must not point git at another repository.
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
    const child = spawn('git', args, { cwd, env: { ...clean, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...env }, windowsHide: true, timeout });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => reject(new GitError(e.code === 'ENOENT' ? 'Git is not installed. Get it from https://git-scm.com and start Bluepencil again.' : e.message)));
    child.on('close', (code) => {
      if (ok.includes(code)) resolve({ code, out: Buffer.concat(out) });
      else reject(new GitError(`git ${args.find((a) => !a.startsWith('-'))} failed: ${Buffer.concat(err).toString('utf8').trim().slice(0, 400) || `exit ${code}`}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export const lines0 = (buf) => buf.toString('utf8').split('\0').filter(Boolean);
