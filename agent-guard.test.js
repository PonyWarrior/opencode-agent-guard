// Self-test: node --test agent-guard.test.js  (no OpenCode, no real locks)
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
// isolated settings: root C:\work\proj, everything else default (no locks)
const cfgDir = mkdtempSync(join(tmpdir(), "agent-guard-test-"))
writeFileSync(join(cfgDir, "agent-guard.config.json"), JSON.stringify({ root: "C:\\work\\proj", stateDir: cfgDir }))
process.env.AGENT_GUARD_CONFIG = join(cfgDir, "agent-guard.config.json")
const { firstLine, hasMarker, makeGuard, markerState, PAUSE_MSG, renderBoard, underRoot } = await import("./index.js")

test("marker parsing", () => {
  for (const t of ["DONE", "DONE - shipped", "**DONE** x", "\n\n  BLOCKED: no client", "# QUESTION: which flag?", "> DONE."])
    assert.ok(hasMarker(t), t)
  for (const t of ["", "Next I'll find which quest flag...", "DONEZO", "BLOCKED no colon", "I am DONE", "Done"])
    assert.ok(!hasMarker(t), t)
  assert.equal(firstLine("\n  **DONE** ok\nmore"), "DONE** ok")
})

let ev = 0
function rig({ dir = "C:\\work\\proj\\server", parentID = "ses_parent", text = "Next I'll find which quest flag...", jobs = [], restart = false, locks = [], busy = [], board } = {}) {
  const s = { prompts: [], logs: [], released: [], t: 1_000_000, text, jobs, locks, busy, dir, board }
  const ctx = {
    session: {
      get: async () => { if (s.getFails) throw new Error("get failed"); return { parentID, title: "child", location: { directory: s.dir } } },
      context: async () => s.messages ?? [{ type: "user", content: [] }, { type: "assistant", content: [{ type: "text", text: s.text }] }],
      prompt: async (p) => { s.prompts.push(p) },
    },
  }
  const io = {
    now: () => s.t, log: (l) => s.logs.push(l),
    sleep: async () => { s.t += 5000; if (restart) await s.end("session.execution.started") },  // restart = a new turn began while settling
    readBoard: () => s.board ?? {}, writeBoard: (b) => { s.board = b; s.boardWrites = (s.boardWrites ?? 0) + 1 },
    locksOf: () => s.locks, busyClients: async () => s.busy, clientPath: (k) => `client ${k}`,
    release: async (owner) => { s.released.push(owner); return { ok: true, out: "released" } },
  }
  const { handle, idle, toolStart, broadcast } = makeGuard(ctx, io)
  s.broadcast = broadcast
  s.tool = (input, tool = "shell") => toolStart({ tool, sessionID: "ses_child", input })
  s.end = (type = "session.execution.succeeded", data = {}) => {
    if (type === "session.execution.succeeded") idle({ sessionID: "ses_child", background: s.jobs })  // the hook runs just before
    return handle({ id: `ev${++ev}`, type, data: { sessionID: "ses_child", ...data } })
  }
  return s
}
beforeEach(() => { delete globalThis.__agentGuard })

test("rate limit: 2 nudges per hour, then GAVE UP once, then nudges again after an hour", async () => {
  const s = rig()
  await s.end(); await s.end()
  assert.equal(s.prompts.length, 2)
  await s.end(); await s.end()
  assert.equal(s.prompts.length, 2)
  assert.equal(s.logs.filter((l) => l.startsWith("GAVE UP")).length, 1)
  assert.match(s.logs[0], /NUDGE 1\/2 ses_child "child" last="Next I'll find which quest flag..."/)
  s.t += 3600_001
  await s.end()
  assert.equal(s.prompts.length, 3)
})

test("marker: no nudge, locks released", async () => {
  const s = rig({ text: "DONE: all good", locks: [{ key: "A", owner: "pr-1" }] })
  await s.end()
  assert.deepEqual([s.prompts.length, s.released], [0, ["pr-1"]])
})

test("background shell running: no nudge, no release", async () => {
  const s = rig({ jobs: [{ kind: "shell", status: "running" }], locks: [{ key: "A", owner: "pr-1" }] })
  await s.end()
  assert.equal(s.board.ses_child.state, "background")  // no marker: shown as waiting on its job
  s.logs = []
  for (const type of ["session.execution.succeeded", "session.execution.failed", "session.deleted"]) await s.end(type)
  assert.deepEqual([s.prompts.length, s.released.length], [0, 0])
  assert.ok(s.logs.length === 3 && s.logs.every((l) => l.startsWith("KEEP A pr-1 ses_child: background work")), s.logs.join("\n"))
  delete globalThis.__agentGuard
  const t = rig({ jobs: [{ kind: "shell" }], locks: [{ key: "A", owner: "pr-1" }], text: "QUESTION: which flag?" })
  await t.end()
  assert.deepEqual([t.board.ses_child.state, t.released.length], ["QUESTION", 0])  // the marker shows, the lock stays
  t.jobs = []; t.text = "DONE"  // the shell finished and woke the session, which then ended properly
  await t.end()
  assert.deepEqual([t.prompts.length, t.released], [0, ["pr-1"]])
})

test("background shell started in a turn that then fails: no release", async () => {
  const s = rig({ text: "DONE", locks: [{ key: "A", owner: "pr-1" }] })
  await s.end()  // normal turn end, nothing running: released
  s.released = []
  s.tool({ command: "robot.ps1", background: true })
  await s.end("session.execution.failed")
  await s.end("session.execution.interrupted", { reason: "user" })
  assert.deepEqual(s.released, [])
  // a foreground shell (may move to the background after its timeout) also blocks; other tools don't
  delete globalThis.__agentGuard
  const t = rig({ text: "DONE", locks: [{ key: "A", owner: "pr-1" }] })
  t.tool({ path: "x" }, "read")
  await t.end("session.execution.failed")
  assert.deepEqual(t.released, ["pr-1"])
  t.released = []
  t.tool({ command: "robot.ps1" })
  await t.end("session.execution.failed")
  assert.deepEqual(t.released, [])
})

test("deleted session: released only if it was seen as a child", async () => {
  const top = rig({ parentID: null, locks: [{ key: "A", owner: "u" }] })
  await top.end("session.execution.started"); await top.end("session.deleted")
  delete globalThis.__agentGuard  // the rigs share one session id
  const unseen = rig({ locks: [{ key: "A", owner: "u" }] })
  await unseen.end("session.deleted")
  delete globalThis.__agentGuard
  const child = rig({ locks: [{ key: "A", owner: "pr-1" }] })
  await child.end("session.execution.started"); await new Promise(setImmediate)  // let the child lookup finish
  await child.end("session.deleted")
  assert.deepEqual([top.released, unseen.released, child.released], [[], [], ["pr-1"]])
})

test("stall check reads only the last turn", async () => {
  const s = rig()
  s.messages = [{ type: "assistant", content: [{ type: "text", text: "DONE earlier" }] }, { type: "synthetic", content: [] },
    { type: "assistant", content: [{ type: "tool", name: "shell" }] }]
  await s.end()
  assert.equal(s.prompts.length, 1)
})

test("two turn ends within the settle window: only the latest acts", async () => {
  const s = rig()
  await Promise.all([s.end(), s.end()])
  assert.equal(s.prompts.length, 1)
})

test("game running on the client: lock kept", async () => {
  const s = rig({ text: "DONE", locks: [{ key: "A", owner: "pr-1" }, { key: "B", owner: "pr-1b" }], busy: ["client A"] })
  await s.end()
  assert.deepEqual(s.released, ["pr-1b"])
  assert.match(s.logs[0], /^KEEP A pr-1/)
})

test("root path normalisation", () => {
  const root = "C:\\work\\proj"
  for (const d of [root, "c:/work/proj", "c:/work/proj/server/.claude/worktrees/x", "C:\\WORK\\proj\\tools\\"])
    assert.ok(underRoot(d, root), d)
  for (const d of ["C:\\work\\other", "C:\\work\\proj-old\\x", "C:\\work", "", undefined])
    assert.ok(!underRoot(d, root), String(d))
  assert.ok(underRoot("c:/work/proj/x", "C:/work/proj/"))
  const roots = [root, "C:\\Users\\me"]  // a list: any of them
  for (const d of ["C:\\Users\\me", "c:/work/proj/x"]) assert.ok(underRoot(d, roots), d)
  for (const d of ["C:\\Users\\other", ""]) assert.ok(!underRoot(d, roots), d)
  assert.ok(underRoot("anything", []))
})

test("child outside the root: no nudge, no release, no log (turn end, failure, deletion)", async () => {
  const s = rig({ dir: "C:\\work\\other\\server", locks: [{ key: "A", owner: "x" }] })
  await s.end("session.execution.started"); await new Promise(setImmediate)
  await s.end(); await s.end("session.execution.failed"); await s.end("session.deleted")
  assert.deepEqual([s.prompts.length, s.released.length, s.logs.length], [0, 0, 0])
  delete globalThis.__agentGuard
  const wt = rig({ dir: "c:/work/proj/server/.claude/worktrees/x" })  // worktree inside the root: acts
  await wt.end()
  assert.equal(wt.prompts.length, 1)
})

test("session moved out of the root: ignored from the next turn end", async () => {
  const s = rig()
  await s.end("session.execution.started"); await new Promise(setImmediate)
  s.dir = "C:\\work\\other"
  await s.end()
  assert.equal(s.prompts.length, 0)
})

test("session.get failing: no log line (not known to be ours)", async () => {
  const s = rig({ dir: "C:\\work\\other" })
  s.getFails = true
  await s.end(); await s.end("session.execution.interrupted", { reason: "user" })
  assert.deepEqual([s.prompts.length, s.logs.length], [0, 0])
})

test("top-level session: never touched", async () => {
  const s = rig({ parentID: null, locks: [{ key: "A", owner: "u" }] })
  await s.end(); await s.end("session.execution.failed")
  assert.deepEqual([s.prompts.length, s.released.length], [0, 0])
})

test("session restarted while settling: nothing", async () => {
  const s = rig({ restart: true, locks: [{ key: "A", owner: "pr-1" }] })
  await s.end()
  assert.deepEqual([s.prompts.length, s.released.length], [0, 0])
})

test("nudged: locks kept; failed/deleted: released without nudge; superseded/shutdown: ignored", async () => {
  const s = rig({ locks: [{ key: "A", owner: "pr-1" }] })
  await s.end()
  assert.deepEqual([s.prompts.length, s.released.length], [1, 0])
  await s.end("session.execution.interrupted", { reason: "superseded" })
  await s.end("session.execution.interrupted", { reason: "shutdown" })
  assert.equal(s.released.length, 0)
  await s.end("session.execution.failed")
  await s.end("session.deleted")
  assert.deepEqual([s.prompts.length, s.released.length], [1, 2])
})

test("PAUSED: is a marker; board states", async () => {
  assert.ok(hasMarker("PAUSED: tools\\checks\\resume\\x.md"))
  assert.equal(markerState("**QUESTION:** which?"), "QUESTION")
  assert.equal(markerState("Next I'll"), null)
  const s = rig({ text: "PAUSED: H:\\n.md" })
  await s.end()
  assert.deepEqual([s.prompts.length, s.board.ses_child.state, s.board.ses_child.line], [0, "PAUSED", "PAUSED: H:\\n.md"])
  s.text = "still going"; await s.end()
  assert.equal(s.board.ses_child.state, "nudged")
  await s.end("session.execution.failed")
  assert.equal(s.board.ses_child.state, "failed")
  await s.end("session.deleted")
  assert.equal(s.board.ses_child, undefined)
})

test("broadcast: pause skips DONE/PAUSED and helpers, resume sends the note", async () => {
  const s = rig({ board: { a: { state: "running", parentID: "main", title: "A" }, b: { state: "DONE", parentID: "main" },
    c: { state: "PAUSED", parentID: "main", line: "PAUSED: H:\\r\\c.md" }, h: { state: "running", parentID: "a" } } })
  assert.deepEqual(await s.broadcast("pause"), ["a"])
  assert.equal(s.prompts[0].text, PAUSE_MSG)
  assert.deepEqual(await s.broadcast("resume"), ["c"])
  assert.match(s.prompts[1].text, /read H:\\r\\c\.md and continue/)
  assert.equal(s.board.c.state, "running")
  assert.deepEqual(await s.broadcast("bogus"), [])
})

test("renderBoard: helpers hidden, newest first, pipes escaped", () => {
  const md = renderBoard({ a: { state: "DONE", title: "x|y", updated: 0, line: "DONE ok" }, b: { state: "running", title: "B", updated: 120000 },
    h: { state: "running", parentID: "a", updated: 1 } }, { b: "A (owner)" }, 180000)
  const rows = md.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| State"))
  assert.equal(rows.length, 2)
  assert.match(rows[0], /^\| running \| B \| b \| 1 min ago \| A \(owner\) \|/)
  assert.match(rows[1], /x\/y/)
})