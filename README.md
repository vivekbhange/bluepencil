# Bluepencil

Give a task to an AI coding agent without giving it your project. Bluepencil makes a copy, the agent works there, and you decide what comes back.

![The agent asks before it runs the tests](docs/ask.png)

- **Your files stay as they are.** Each task works on its own copy, with your uncommitted work included. You see every change first, choose the files you want, and can undo the approval exactly.
- **It asks before risky steps.** Reading and editing in the copy just runs. Installing packages, running code, using the network or reading outside the copy waits for you. Writing outside the copy with the edit tools is blocked.
- **It runs on your own PC.** Windows, Mac and Linux, with nothing to set up besides Node.js and Git. No server, no account with us, no tracking.
- **You can walk away.** Up to three tasks run at once. The browser tells you when one needs you.

## Try it

You need [Node.js](https://nodejs.org) 22 or newer and [Git](https://git-scm.com).

```
git clone https://github.com/vivekbhange/bluepencil
cd bluepencil
npm run demo
```

The demo uses a sample project and a scripted agent: no account, no cost.

For real work, install the agent and start Bluepencil with your project:

```
npm install
npm start -- C:\path\to\your\project
```

It uses the sign-in of [Claude Code](https://claude.com/claude-code) on this computer, or `ANTHROPIC_API_KEY` if you set it. Your prompts and the files the agent reads go to Anthropic, as they do in Claude Code. A task stops at the spending limit you give it.

## How a task goes

1. You write what should be done and choose the project folder.
2. Bluepencil copies the project. Files that usually hold keys, such as `.env`, stay out even when they are committed, and so do ignored files and folders like `node_modules`. The log lists the files with keys it left out.
3. The agent works. The margin of the log shows what happened to each step: ran, you allowed, you refused, or blocked.
4. When it needs something, a card shows the exact command and why it was held. Allow it once, allow it for this task, or refuse and say what to do instead.
5. You review the changes and put the files you want into your project. Nothing is committed for you.
6. If you edited one of those files in the meantime, it is not overwritten: Bluepencil names the file and takes the whole approval back.

![Reviewing the changes](docs/review.png)

## What it does not protect you from

Bluepencil is a gate and a copy, not a sandbox. A command you allow runs as you, with your rights. Allowing `npm test` runs whatever the tests contain, including code the agent just wrote, and that code could reach files outside the copy. If you do not trust a project at all, run Bluepencil inside a virtual machine. [SECURITY.md](SECURITY.md) has the details.

## Options

```
bluepencil [folder]      start with this project chosen
  --demo                 sample project and scripted agent
  --port <number>        default 4747
  --model <name>         the Claude model to use
  --no-open              do not open the browser
```

Copies and logs are kept in `%LOCALAPPDATA%\bluepencil`, `~/Library/Application Support/bluepencil` or `~/.local/share/bluepencil`; `BLUEPENCIL_DATA` changes that. Deleting a task deletes its copy. Claude Code keeps its own record of each conversation in its usual folder.

## Where the idea comes from

[Dreamshift](https://github.com/dreamshiftdev/dreamshift) showed how useful a calm place for agent work is. It does far more: teams, servers, several kinds of agents. Bluepencil is a small, separate program, written from scratch, for one person on one computer who wants to stay in charge of each step.

## Development

Plain JavaScript, no build step, one dependency (the [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript), under Anthropic's own terms). `npm test` runs all tests with the scripted agent.

| File | What it does |
|---|---|
| `src/command.js` | Judges a shell command: harmless, ask, or dangerous. When in doubt, it asks. |
| `src/policy.js` | Decides about each step of the agent. |
| `src/workspace.js` | Makes the copy, finds the changes, approves and undoes. |
| `src/tasks.js` | Runs tasks and keeps them on disk. |
| `src/engine-claude.js` | Connects Claude Code to the gate. |
| `src/server.js`, `web/` | The page in your browser. |

## Author

Built by [Vivek Bhange](https://vivekbhange.tech), Full-Stack AI Engineer.
More open-source projects: https://vivekbhange.tech/projects/

## License

MIT © 2026 Vivek Bhange. See [LICENSE](LICENSE).
