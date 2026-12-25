// Runs a turn with Claude Code through the Claude Agent SDK. It uses the sign-in Claude Code already has on this
// computer, or ANTHROPIC_API_KEY; Bluepencil never sees or stores either.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit', 'Bash', 'WebFetch', 'WebSearch', 'AskUserQuestion'];
const SEVEN_DAYS_S = 7 * 24 * 3600;

const RULES = `You work in Bluepencil. The folder you are in is a copy of the person's project, made for this task.
- Change files only in this folder, with the Edit and Write tools. The person reviews your changes and decides what goes into the real project. Do not try to reach the original, push, publish or deploy.
- Some steps wait for the person's approval. When one is refused, find another way or say what you could not do; do not try the same thing in a different form.
- Packages may not be installed here, and files with secrets were left out on purpose.
- Ask with AskUserQuestion only when the answer changes what you build.
- End with a short summary in plain words: what changed, how you checked it, and what you could not check.`;

/** The project's own instructions. Read here, because no settings file of the project is loaded: those can run commands. */
function instructions(root) {
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    try {
      const file = path.join(root, name);
      if (!fs.lstatSync(file).isFile()) continue;
      return `\n\nThe project's own instructions (${name}):\n${fs.readFileSync(file, 'utf8').slice(0, 40_000)}`;
    } catch {}
  }
  return '';
}

/** The environment for the agent and its commands: without this computer's other keys and tokens. */
export function cleanEnv(env = process.env) {
  const keep = /^(ANTHROPIC_|CLAUDE_CODE_(USE|OAUTH|GIT_BASH)|CLAUDE_CONFIG_DIR|AWS_(REGION|PROFILE)$|CLOUD_ML_REGION)/i;
  const secret = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|API_?KEY|ACCESS_KEY|_KEY$|_PAT$|_DSN$|DATABASE_URL|CONNECTION_STRING)/i;
  return Object.fromEntries(Object.entries(env).filter(([k]) => keep.test(k) || (!secret.test(k) && !/^(CLAUDECODE|CLAUDE_CODE_|GIT_|BLUEPENCIL_|CDPATH$|BASH_ENV$)/i.test(k))));
}

/** The few harmless Git settings of the person that the copy needs: line endings, long paths, the name on a commit. */
function gitBasics(root) {
  try {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))), GIT_CEILING_DIRECTORIES: path.dirname(path.dirname(root)) };
    const out = execFileSync('git', ['config', '--null', '--get-regexp', '^(core\\.(autocrlf|eol|longpaths|quotepath|excludesfile)|user\\.(name|email))$'], { cwd: path.dirname(root), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    return out.split('\0').filter(Boolean).map((s) => [s.split('\n', 1)[0], s.includes('\n') ? s.slice(s.indexOf('\n') + 1) : 'true']);
  } catch {
    return []; // none of them is set
  }
}

/**
 * What keeps Git and the shell in the copy: no repository but the copy's own, and no program named in any settings. The
 * settings of the computer and the person are left out as a whole: they name programs (Git LFS, converters for Word
 * files, gpg), and the agent could choose which files go through them with a .gitattributes file.
 */
export function copyEnv(root) {
  const git = [['safe.bareRepository', 'explicit'], ...gitBasics(root), ['core.fsmonitor', 'false']];
  return {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1', // a `cd` ends with its command
    GIT_CEILING_DIRECTORIES: path.dirname(root),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    GIT_CONFIG_COUNT: String(git.length),
    ...Object.fromEntries(git.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
  };
}

/**
 * One turn. `gate(tool, input, signal)` resolves to `{ ok, message, input }`; `ask(questions, signal)` to the answers or null.
 * Resolves to `{ ok, text, session, cost }`.
 */
export async function run({ root, prompt, session, budget, signal, gate, ask, emit, model }) {
  let query;
  try {
    ({ query } = await import('@anthropic-ai/claude-agent-sdk'));
  } catch {
    return { ok: false, text: 'The Claude Agent SDK is not installed. Run "npm install" in the Bluepencil folder.' };
  }
  const abortController = new AbortController();
  const stop = () => abortController.abort();
  signal.addEventListener('abort', stop, { once: true });
  const passed = new Set();
  const errors = [];
  let result = null;
  try {
    const stream = query({
      prompt,
      options: {
        cwd: root,
        abortController,
        env: { ...cleanEnv(), ...copyEnv(root), CLAUDE_AGENT_SDK_CLIENT_APP: 'bluepencil/0.1.0', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
        tools: TOOLS,
        permissionMode: 'default',
        // No settings of the person or the project: an "always allow" there would go around the gate.
        settingSources: [],
        strictMcpConfig: true,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: RULES + instructions(root) },
        ...(session ? { resume: session } : {}),
        ...(budget ? { maxBudgetUsd: budget } : {}),
        ...(model ? { model } : {}),
        stderr: (s) => errors.push(s),
        hooks: {
          PreToolUse: [{
            timeout: SEVEN_DAYS_S,
            // A gate that breaks must hold the call back, not wave it through.
            onFailure: 'block',
            hooks: [async (input, id, { signal: s }) => {
              const answer = (permissionDecision, permissionDecisionReason, updatedInput) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason, ...(updatedInput ? { updatedInput } : {}) } });
              if (input.tool_name === 'AskUserQuestion') return answer('ask', 'The person answers.');
              const d = await gate(input.tool_name, input.tool_input, s);
              if (d.ok) passed.add(id ?? input.tool_use_id);
              return answer(d.ok ? 'allow' : 'deny', d.message, d.input);
            }],
          }],
        },
        canUseTool: async (tool, input, { signal: s, toolUseID }) => {
          if (tool === 'AskUserQuestion') {
            const answers = await ask(input.questions ?? [], s);
            return answers ? { behavior: 'allow', updatedInput: { questions: input.questions, answers } } : { behavior: 'deny', message: 'The person did not answer. Decide yourself and say what you assumed.' };
          }
          if (passed.has(toolUseID)) return { behavior: 'allow', updatedInput: input };
          const d = await gate(tool, input, s);
          return d.ok ? { behavior: 'allow', updatedInput: d.input ?? input } : { behavior: 'deny', message: d.message };
        },
      },
    });
    for await (const m of stream) {
      if (m.session_id) session = m.session_id;
      if (m.type === 'assistant' && !m.parent_tool_use_id) {
        for (const part of m.message.content) if (part.type === 'text' && part.text.trim()) emit({ kind: 'says', text: part.text.trim() });
      }
      if (m.type === 'result') result = m;
    }
  } catch (e) {
    if (signal.aborted) return { ok: false, stopped: true, session };
    return { ok: false, text: explain(e.message, errors.join('')), session };
  } finally {
    signal.removeEventListener('abort', stop);
  }
  if (signal.aborted) return { ok: false, stopped: true, session };
  if (!result) return { ok: false, text: explain('Claude Code ended without an answer.', errors.join('')), session };
  const cost = result.total_cost_usd;
  if (result.subtype === 'error_max_budget_usd') return { ok: false, text: 'The task reached its spending limit. Send a message to go on with a new limit.', session, cost };
  if (result.is_error) return { ok: false, text: explain(result.result ?? result.errors?.join('\n') ?? result.subtype, ''), session, cost };
  return { ok: true, text: result.result, session, cost };
}

function explain(message, stderr) {
  const all = `${message}\n${stderr}`;
  if (/\/login|not logged in|authentication|invalid api key|401/i.test(all)) return 'Claude Code is not signed in on this computer. Open a terminal, run "claude", sign in, then try again.';
  return String(message).trim().slice(0, 1000) || 'Claude Code stopped with an error.';
}
