# opencode-agent-guard

An OpenCode V2 server plugin for running many background subagents at once. It only acts on **child** sessions, never on your top-level session.

## What it does

1. **Stall catcher.** Every agent turn should start with `DONE`, `BLOCKED:`, `QUESTION:` or `PAUSED:`. A child whose turn ends without one, and with no background job running, gets one follow-up prompt asking it to continue or say why it stopped. A marker shows on the board even while a background job runs. At most 2 per session per hour; after that `GAVE UP` is logged.
2. **Status board.** Each agent's state (running, background (turn ended while its background job runs), DONE, BLOCKED, QUESTION, PAUSED, nudged, stalled, failed, interrupted), its last reply line, the time since it last changed and any lock it holds, written to a Markdown file (`AGENTS-BOARD.md` by default). The state is kept in `board.json`, so it survives restarts. Helpers that agents start themselves are left off.
3. **Pause / resume everything.** `broadcast.ps1 pause` (or `broadcast.sh pause`) tells every agent that isn't DONE or PAUSED to stop safely, write a resume note and reply `PAUSED: <note path>`. After a reboot, `broadcast.ps1 resume` sends each paused agent back to its own note. Handy before restarting the machine or OpenCode.
4. **Optional lock release.** If you guard shared resources with lock folders, the plugin releases a session's lock when its turn ends with nothing running (see `locks` below).

## Install

Clone this repo, then add its folder to `plugins` in `~/.config/opencode/opencode.json`:

```json
{ "plugins": ["C:/path/to/opencode-agent-guard"] }
```

Restart OpenCode. Tell your agents (for example in `AGENTS.md`) to start every reply with one of the four markers.

## Settings

Copy `agent-guard.config.example.json` to `agent-guard.config.json` (or point `AGENT_GUARD_CONFIG` at a file). Every key is optional.

| Key | Default | Meaning |
|---|---|---|
| `root` | empty (all) | Only child sessions whose directory is this folder or inside it. A list of folders also works. A session's directory is where it was started, not where it works: with `opencode serve --service` that is often your home folder, so list it too |
| `stateDir` | plugin folder | Where `board.json` and `broadcast.txt` live |
| `logFile` | `agent-guard.log` | Log of nudges, broadcasts, lock releases and errors |
| `boardFile` | `AGENTS-BOARD.md` | The Markdown board |
| `pauseMessage` / `resumeMessage` | built in | Prompts sent by a broadcast; `{note}` in the resume message becomes the note path from the agent's `PAUSED:` line |
| `locks` | none | `dir` holding `client-<key>.lock\owner.txt`, `clients` (key to folder), `processName` (a process running from that folder keeps the lock; Windows only), `releaseCommand` (argv, `{owner}` replaced) |

A lock's `owner.txt` has `<owner> since <time>` on line 1 and a line `session <session id>`.

Relative paths in the config are relative to the config file.

## Test

```
node --test agent-guard.test.js
```

The tests use fake OpenCode and file I/O; they don't touch real sessions or locks.

## Notes

- Built against the OpenCode V2 plugin API (`ctx.session.get/context/prompt`, `ctx.event.subscribe`, `experimental.idle` and `execute.before` hooks).
- The broadcast is file-based so a script, a scheduled job or another tool can trigger it.

## License

MIT