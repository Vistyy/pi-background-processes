# Pi background processes

This Pi extension runs commands that are explicitly documented as long-running without replacing foreground Bash.

## Installation

Install a released version from GitHub:

```sh
pi install git:github.com/Vistyy/pi-background-processes@v0.2.1
```

Restart Pi after installation.

## Agent tools

- `bg_run` starts a fixed batch of one or more named commands and returns immediately.
  Each task requires a short human-readable name and the exact Bash command.
  An optional execution timeout terminates that task with status `timed_out`.
  A one-task batch is valid.
- `bg_status` inspects retained task state without waiting.
- `bg_logs` reads bounded captured output.
- `bg_kill` stops one task.

While tasks run, one concise line above the input shows their short names.
Use `/ps` to list IDs, statuses, durations, and other task details.

Each `bg_run` call creates one fixed batch.
The extension queues one session message and wakes Pi after every task in that batch settles.
If Pi is active, it defers that notification until the parent turn settles.
Use foreground Bash when a command result is an immediate dependency in the current turn.

## Scope

Tasks outlive turns but not Pi sessions.
At most eight tasks run concurrently, and the most recent 32 terminal task records remain inspectable.
Pi kills active tasks during session shutdown or extension reload.
The extension stores task state in memory and creates a private operating-system temporary output file only when output exceeds Pi's normal Bash display limits.
It does not create bookkeeping files in the project.
Commands still run with the user's operating-system permissions and can modify the project or other accessible files.

The extension does not provide a PTY, standard-input forwarding, readiness detection, persistence across sessions, or strict containment of descendants that deliberately escape their process group.
An escaped descendant that keeps the output pipe open can prevent its batch from settling.
`bg_kill` returns an error if cancellation does not settle within five seconds, while the task remains inspectable and can still report its eventual terminal state.

## Development

```sh
pnpm install
pnpm run check
```
