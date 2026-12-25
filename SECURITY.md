# Security

## What Bluepencil promises

- Without your answer, the agent cannot change files outside its copy, run project code, use the network, or read files outside the copy or files that look like they hold keys.
- "Allow for this task" covers the command you saw. For commands like `npm test` or `eslint src` it also covers other file names, or more words after `--`. Any other option is asked about again. Steps marked as dangerous are asked about every time.
- Your project changes only when you approve, only the files you chose, and only in the version you were looking at. A file whose change is too long to show, or that has hidden or look-alike characters, says so and is not ticked for you. If you changed one of them since the copy was made, it is not overwritten and the whole approval is taken back.
- Settings, hooks and tool servers of the project or of your Claude Code are not loaded, so none of them can loosen the gate. The agent's Git does not use the programs named in your Git settings either, such as Git LFS or converters for Word files.
- The page is served to this computer only (127.0.0.1) and opens only with a link that works once. Other web pages cannot use it.

## What it does not promise

- **It is not a sandbox.** A command you allow runs with your rights. It can read and change what you can, inside and outside the copy.
- The commands are judged by reading them. That is careful, and it asks when in doubt, but it cannot know what a script does.
- Keys written in ordinary source files are copied like any other text. Files are left out by their names. When such a file was ever committed, looking at old versions with Git is asked about each time.
- Environment variables that look like keys are not passed to the agent. This goes by their names.
- Another program that already runs as you can do what you can, including reading the copies.
- What the agent reads is sent to Anthropic.

## Reporting a problem

Use "Report a vulnerability" on the Security tab of the GitHub repository. Please do not open a public issue for a way around the gate.
