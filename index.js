// agent-guard: OpenCode V2 server plugin that supervises background CHILD sessions (never top-level ones).
//  1. Stall catcher: a child whose turn ends without DONE / BLOCKED: / QUESTION: / PAUSED: on its first line, and with
//     no running background job, gets one follow-up prompt; at most 2 per session per hour, then "GAVE UP" is logged.
//  2. Status board: each child's state (running / background (turn ended, its background job still running) / DONE /
//     BLOCKED / QUESTION / PAUSED / nudged / stalled / failed / interrupted), last reply line, time and held lock, kept in board.json (survives restarts) and rendered to a
//     Markdown file. Only first-level agents are rendered (helpers they start are skipped).
//  3. Broadcast: write "pause" or "resume" into broadcast.txt (broadcast.ps1 / broadcast.sh). pause prompts every
//     rendered agent that is not DONE / PAUSED to stop safely, write a resume note and reply "PAUSED: <note path>";
//     resume prompts every PAUSED agent to read its note and continue. The file is deleted once handled.
//  4. Optional lock release: if "locks" is configured, a lock whose owner.txt (line 1 "<owner> since ...", a line
//     "session <id>") names a session is released with the configured command when that session's turn ends with no
//     background job running and no configured process running from the locked folder.
// Settings: agent-guard.config.json next to this file (or the path in AGENT_GUARD_CONFIG); see README.md.
import { execFile } from "node:child_process"
import { appendFileSync, existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
export function loadConfig(file = process.env.AGENT_GUARD_CONFIG || join(HERE, "agent-guard.config.json")) {
  let c = {}
  try { c = JSON.parse(readFileSync(file, "utf8")) } catch (e) { if (existsSync(file)) throw e }
  const at = (p, d) => (p ? (isAbsolute(p) ? p : join(dirname(file), p)) : join(HERE, d))
  return {
    root: c.root || "",  // empty: every child session
    stateDir: at(c.stateDir, ""), logFile: at(c.logFile, "agent-guard.log"), boardFile: at(c.boardFile, "AGENTS-BOARD.md"),
    pauseMessage: c.pauseMessage || "agent-guard PAUSE: the user is about to restart the machine or OpenCode. Finish or safely stop the current step, release anything you hold, commit or note uncommitted work. Then write a resume note (session id, task, branch/head, worktree, what is done, the exact next step, anything that will be lost). Reply with one line: PAUSED: <path of that note>.",
    resumeMessage: c.resumeMessage || "agent-guard RESUME: read {note} and continue from its next step. Re-check anything that may have changed while you were paused before relying on old results.",
    locks: c.locks ?? null,  // { dir, clients: { key: folder }, releaseCommand: [file, ...args with {owner}], processName }
  }
}
const CFG = loadConfig()

/** Whether dir is a root or inside one (worktrees included): case-insensitive, either slash style. root: a folder or a
 *  list of folders (a session's directory is where it was started, e.g. the home folder for a server run as a service).
 *  Empty: always. */
export function underRoot(dir, root = CFG.root) {
  const roots = [root].flat().filter(Boolean)
  if (!roots.length) return true
  const norm = (p) => `${p ?? ""}`.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase()
  const d = norm(dir)
  return Boolean(d) && roots.map(norm).some((r) => d === r || d.startsWith(`${r}\\`))
}
const NUDGE = "agent-guard: your turn ended without DONE / BLOCKED: / QUESTION: / PAUSED:. If work remains, continue it now; otherwise start your reply with one of those."
export const PAUSE_MSG = CFG.pauseMessage
export const resumeMsg = (note) => CFG.resumeMessage.replace("{note}", note || "your resume note")
const HOUR = 3600_000, MAX_NUDGES = 2, SETTLE_MS = 5000

/** First non-empty line, minus leading markdown decoration (`**DONE**`, `# DONE`, `> DONE`). */
export function firstLine(text) {
  return (text.split(/\r?\n/).find((l) => l.trim()) ?? "").replace(/^[\s*_#>`]+/, "").trim()
}
export const hasMarker = (text) => /^(DONE\b|BLOCKED:|QUESTION:|PAUSED:)/.test(firstLine(text))
/** Board state word from a reply: DONE / BLOCKED / QUESTION / PAUSED, else null. */
export const markerState = (text) => hasMarker(text) ? firstLine(text).match(/^(DONE|BLOCKED|QUESTION|PAUSED)/)[1] : null

/** Markdown board of first-level agents (a session whose parent is on the board is a helper and is skipped). */
export function renderBoard(board, locks = {}, now = Date.now()) {
  const cell = (s) => `${s ?? ""}`.replace(/\|/g, "/").replace(/\r?\n/g, " ")
  const age = (t) => { const m = Math.round((now - t) / 60000); return m < 60 ? `${m} min` : `${(m / 60).toFixed(1)} h` }
  const rows = Object.entries(board).filter(([, a]) => !board[a.parentID])
    .sort(([, a], [, b]) => b.updated - a.updated)
    .map(([id, a]) => `| ${a.state} | ${cell(a.title)} | ${id} | ${age(a.updated)} ago | ${locks[id] ?? ""} | ${cell(a.line).slice(0, 160)} |`)
  return [`# Agents board (agent-guard, ${new Date(now).toISOString()})`, "",
    "Written by agent-guard; do not edit. Pause/resume all agents: broadcast.ps1 pause|resume (or broadcast.sh).", "",
    "| State | Title | Session | Last change | Lock | Last reply / note |", "|---|---|---|---|---|---|", ...rows, ""].join("\n")
}

const run = (file, args) => new Promise((res) => execFile(file, args, { windowsHide: true, timeout: 60_000 },
  (err, stdout, stderr) => res({ ok: !err, out: `${stdout}${stderr}`.trim() })))
const LOCKS = CFG.locks

/** Real side effects; the self-test replaces these. */
export const realIO = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (line) => appendFileSync(CFG.logFile, `${new Date().toISOString()} ${line}\n`),
  /** [{ key, owner }] of configured locks whose owner.txt names this session. */
  locksOf(sessionID) {
    const found = []
    for (const key of Object.keys(LOCKS?.clients ?? {})) {
      let lines
      try { lines = readFileSync(join(LOCKS.dir, `client-${key}.lock`, "owner.txt"), "utf8").split(/\r?\n/).map((l) => l.trim()) } catch { continue }
      const owner = lines[0]?.match(/^(.*) since /)?.[1]
      if (owner && lines.includes(`session ${sessionID}`)) found.push({ key, owner })
    }
    return found
  },
  /** Folders (real paths) a configured process runs from. Throws on failure. Windows only (PowerShell). */
  async busyClients() {
    if (!LOCKS?.processName) return []
    const r = await run("powershell.exe", ["-NoProfile", "-Command", `Get-Process '${LOCKS.processName.replace(/'/g, "")}' -ErrorAction SilentlyContinue | % Path`])
    if (!r.ok) throw new Error(`Get-Process failed: ${r.out}`)
    return r.out.split(/\r?\n/).filter(Boolean).map((p) => {
      try { return realpathSync(dirname(p)).toLowerCase() } catch { return dirname(p).toLowerCase() }
    })
  },
  clientPath: (key) => realpathSync(LOCKS.clients[key]).toLowerCase(),
  readBoard() { try { return JSON.parse(readFileSync(join(CFG.stateDir, "board.json"), "utf8")) } catch { return {} } },
  writeBoard(board) {
    writeFileSync(join(CFG.stateDir, "board.json"), JSON.stringify(board, null, 1))
    const locks = {}
    for (const id of Object.keys(board)) { const l = realIO.locksOf(id); if (l.length) locks[id] = l.map((x) => `${x.key} (${x.owner})`).join(", ") }
    writeFileSync(CFG.boardFile, renderBoard(board, locks))
  },
  /** "pause" / "resume" from broadcast.txt (then deleted), else null. */
  takeBroadcast() {
    const f = join(CFG.stateDir, "broadcast.txt")
    if (!existsSync(f)) return null
    const cmd = readFileSync(f, "utf8").trim().toLowerCase()
    unlinkSync(f)
    return cmd
  },
  release: (owner) => { const [file, ...args] = LOCKS.releaseCommand; return run(file, args.map((a) => a.replace("{owner}", owner))) },
}

/** Event handling, independent of the event stream so the self-test can drive it. */
export function makeGuard(ctx, io = realIO) {
  // shared across plugin instances (one per location) and reloads: one nudge per event, counts survive reloads
  const g = (globalThis.__agentGuard ??= { seen: new Set(), nudges: new Map(), gaveUp: new Set(), latest: new Map(), started: new Map(), bg: new Map(), child: new Map(), parent: new Map() })
  g.board ??= io.readBoard()
  /** Board update; best effort (a board write failure must never break the guard). */
  async function mark(sessionID, state, line) {
    const a = (g.board[sessionID] ??= { title: "", parentID: g.parent.get(sessionID) ?? null })
    if (!a.title) a.title = await title(sessionID)
    a.state = state; a.updated = io.now(); if (line !== undefined) a.line = line
    try { io.writeBoard(g.board) } catch (e) { io.log(`ERROR board: ${e?.message ?? e}`) }
  }

  /** Memoized, so a deleted session (no longer readable) is still known to be a child. */
  /** A child session whose directory is under ROOT (the plugin is in the global config; other projects are left alone). */
  // fresh: re-read, since a session can be moved to another directory (session.move)
  async function isChild(sessionID, fresh = false) {
    if (fresh || !g.child.has(sessionID)) {
      const info = await ctx.session.get({ sessionID })
      g.child.set(sessionID, Boolean(info.parentID) && underRoot(info.location?.directory))
      if (info.parentID) g.parent.set(sessionID, info.parentID)
    }
    return g.child.get(sessionID)
  }
  // The plugin API has no job/shell listing. The experimental.idle hook reports the session's (and descendants') running
  // background work at each normal turn end; a tool call with background: true marks it busy at once, so a turn that
  // fails or is interrupted after starting a background shell keeps its locks (until the next idle report clears it).
  const bgRunning = (sessionID) => g.bg.get(sessionID) === true
  /** experimental.idle hook body. */
  const idle = (input) => { g.bg.set(input.sessionID, input.background.length > 0) }
  /** tool execute.before hook body. */
  // any shell call counts: a foreground shell that outlives its timeout moves to the background on its own
  const toolStart = (input) => { if (["shell", "bash", "Bash"].includes(input.tool) || input.input?.background === true) g.bg.set(input.sessionID, true) }
  const title = async (sessionID) => { try { return (await ctx.session.get({ sessionID })).title ?? "" } catch { return "" } }

  async function lastAssistantText(sessionID) {
    const messages = await ctx.session.context({ sessionID })
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.type === "user" || m.type === "synthetic") break  // start of the last turn: never read an older reply
      if (m.type !== "assistant") continue
      const text = (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n")
      if (text.trim()) return text
    }
    return ""
  }

  /** Board update from a reply with a marker; returns whether it had one. */
  async function markReply(sessionID, text) {
    if (!hasMarker(text)) return false
    g.gaveUp.delete(sessionID); await mark(sessionID, markerState(text), firstLine(text).slice(0, 300))
    return true
  }

  /** Returns true when a nudge was sent (the session is working again). */
  async function stallCheck(sessionID) {
    const text = await lastAssistantText(sessionID)
    if (await markReply(sessionID, text)) return false
    const now = io.now()
    const recent = (g.nudges.get(sessionID) ?? []).filter((t) => now - t < HOUR)
    const last = JSON.stringify(firstLine(text).slice(0, 200))
    if (recent.length >= MAX_NUDGES) {
      if (!g.gaveUp.has(sessionID)) { g.gaveUp.add(sessionID); io.log(`GAVE UP ${sessionID} "${await title(sessionID)}" last=${last}`) }
      await mark(sessionID, "stalled", firstLine(text).slice(0, 300))
      return false
    }
    g.nudges.set(sessionID, [...recent, now])
    io.log(`NUDGE ${recent.length + 1}/${MAX_NUDGES} ${sessionID} "${await title(sessionID)}" last=${last}`)
    await mark(sessionID, "nudged", firstLine(text).slice(0, 300))
    await ctx.session.prompt({ sessionID, text: NUDGE })
    return true
  }

  async function releaseLocks(sessionID, why) {
    const locks = io.locksOf(sessionID)
    if (!locks.length) return
    const busy = await io.busyClients()
    for (const { key, owner } of locks) {
      if (busy.includes(io.clientPath(key))) { io.log(`KEEP ${key} ${owner} ${sessionID}: game running (${why})`); continue }
      const r = await io.release(owner)
      io.log(`RELEASE ${key} ${owner} ${sessionID} (${why}): ${r.out}`)
    }
  }

  async function handle(event) {
    const sessionID = event.data?.sessionID
    if (event.type === "session.execution.started") {
      if (sessionID) { g.started.set(sessionID, io.now()); isChild(sessionID, true).then((c) => c && mark(sessionID, "running")).catch(() => {}) }
      return
    }
    if (!sessionID || g.seen.has(event.id)) return
    g.seen.add(event.id)
    if (g.seen.size > 10_000) g.seen.clear()
    // superseded: a new prompt took over; shutdown: the server is stopping/reloading, the agent resumes later
    if (event.type === "session.execution.interrupted" && ["superseded", "shutdown"].includes(event.data.reason)) return
    g.latest.set(sessionID, event.id)  // only the session's latest end event acts
    const ended = io.now()
    let ours = false  // errors are logged only for sessions known to be in-root children
    try {
      const deleted = event.type === "session.deleted"
      // a deleted session can't be read: act only if it was seen to be a child (memoized while it ran)
      if (deleted ? g.child.get(sessionID) !== true : !(await isChild(sessionID, true))) {
        if (deleted) for (const m of [g.started, g.bg, g.child]) m.delete(sessionID)
        return
      }
      ours = true
      if (!deleted) {
        await io.sleep(SETTLE_MS)  // a queued message (e.g. a job notification) may restart it right away
        if ((g.started.get(sessionID) ?? 0) >= ended || g.latest.get(sessionID) !== event.id) return
      }
      const bg = bgRunning(sessionID)
      if (deleted) {
        for (const m of [g.started, g.bg, g.nudges, g.gaveUp, g.latest, g.child, g.parent]) m.delete(sessionID)
        delete g.board[sessionID]
        try { io.writeBoard(g.board) } catch (e) { io.log(`ERROR board: ${e?.message ?? e}`) }
      } else if (event.type !== "session.execution.succeeded") await mark(sessionID, event.type.split(".").pop())  // failed / interrupted
      if (bg) {  // a background robot may be holding the client: no nudge, no release, but a marker still shows
        if (event.type === "session.execution.succeeded" && !(await markReply(sessionID, await lastAssistantText(sessionID)))) await mark(sessionID, "background")
        for (const { key, owner } of io.locksOf(sessionID)) io.log(`KEEP ${key} ${owner} ${sessionID}: background work (${event.type})`)
        return
      }
      if (event.type === "session.execution.succeeded" && (await stallCheck(sessionID))) return
      await releaseLocks(sessionID, event.type)
    } catch (e) {
      if (ours) io.log(`ERROR ${sessionID} ${event.type}: ${e?.message ?? e}`)
    }
  }
  /** Handles a broadcast command; returns the sessions prompted. */
  async function broadcast(cmd) {
    const top = Object.entries(g.board).filter(([, a]) => !g.board[a.parentID])
    const targets = cmd === "pause" ? top.filter(([, a]) => !["DONE", "PAUSED"].includes(a.state))
      : cmd === "resume" ? top.filter(([, a]) => a.state === "PAUSED") : []
    if (!targets.length) { io.log(`BROADCAST ${cmd}: no targets`); return [] }
    for (const [id, a] of targets) {
      try {
        await ctx.session.prompt({ sessionID: id, text: cmd === "pause" ? PAUSE_MSG : resumeMsg(a.line?.replace(/^PAUSED:\s*/, "")) })
        if (cmd === "resume") await mark(id, "running")
        io.log(`BROADCAST ${cmd} ${id} "${a.title}"`)
      } catch (e) { io.log(`ERROR broadcast ${cmd} ${id}: ${e?.message ?? e}`) }
    }
    return targets.map(([id]) => id)
  }
  return { handle, idle, toolStart, broadcast }
}

const TYPES = ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted"]

export default {
  id: "agent-guard",
  async setup(ctx) {
    const { handle, idle, toolStart, broadcast } = makeGuard(ctx)
    const poll = setInterval(() => {
      try { const c = realIO.takeBroadcast(); if (c) void broadcast(c) } catch (e) { realIO.log(`ERROR broadcast file: ${e?.message ?? e}`) }
    }, 5000)
    const hooks = [await ctx.session.hook("experimental.idle", idle), await ctx.tool.hook("execute.before", toolStart)]
    let stopped = false, iterator, wake
    void (async () => {
      while (!stopped) {
        try {
          iterator = ctx.event.subscribe({ types: TYPES })[Symbol.asyncIterator]()
          for (;;) {
            const next = await iterator.next()
            if (next.done) break
            void handle(next.value)
          }
        } catch (e) {
          realIO.log(`ERROR subscribe: ${e?.message ?? e}`)
        }
        if (!stopped) await new Promise((r) => { wake = r; setTimeout(r, 5000) })
      }
    })()
    return async () => { clearInterval(poll); stopped = true; wake?.(); await iterator?.return?.(); for (const h of hooks) await h.dispose() }
  },
}
