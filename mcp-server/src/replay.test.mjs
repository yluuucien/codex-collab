import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as esbuild from "esbuild";
import { installReplay } from "./replay-app-server.mjs";

const scratch = await mkdtemp(path.join(tmpdir(), "codex-collab-replay-"));
after(() => rm(scratch, { recursive: true, force: true }));
const src = fileURLToPath(new URL(".", import.meta.url));
await esbuild.build({
  entryPoints: ["index", "state-store", "codex-bridge", "codex-locator"].map((name) => path.join(src, `${name}.ts`)),
  outdir: scratch, outExtension: { ".js": ".mjs" }, format: "esm", platform: "node", bundle: true,
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
}).finally(() => esbuild.stop());
const load = (name) => import(pathToFileURL(path.join(scratch, `${name}.mjs`)));
const { CodexStateStore, ThreadRemovedError } = await load("state-store");
const { CodexAppServerBridge } = await load("codex-bridge");
const snapshot = (id, turns, extra = {}) => ({
  id, turns, cwd: "", preview: "", ephemeral: false, status: { type: "idle" },
  createdAt: 1, updatedAt: 2, ...extra,
});
const agent = (id, text) => ({ id, type: "agentMessage", text });

function setup() {
  const bridge = new EventEmitter();
  const store = new CodexStateStore(bridge);
  const threadId = "thread";
  const turnId = "turn";
  const emit = (method, params) => bridge.emit("notification", { method, params: { threadId, turnId, ...params } });
  const start = (item) => emit("item/started", { item });
  const complete = (item) => emit("item/completed", { item });
  return { bridge, store, threadId, turnId, emit, start, complete };
}

test("M01 replies to each server request using its JSON-RPC response shape", () => {
  const bridge = new CodexAppServerBridge();
  const responses = [];
  bridge.proc = { stdin: { write: (line) => responses.push(JSON.parse(line)) } };
  const cases = [
    ...["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].map(
      (method) => [method, { decision: "decline" }]
    ),
    ...["execCommandApproval", "applyPatchApproval"].map(
      (method) => [method, { decision: { denied: { rejection: "declined by non-interactive MCP bridge" } } }]
    ),
    ["item/tool/requestUserInput", { answers: {} }],
    ["item/permissions/requestApproval", { permissions: {}, scope: "turn" }],
    ["mcpServer/elicitation/request", { action: "decline", content: null, _meta: null }],
    ["unknown/method", undefined],
  ];
  for (const [method, result] of cases) {
    bridge.handleLine(JSON.stringify({ id: method, method }));
    const expected = result ? { result } : { error: { code: -32601, message: `Method not found: ${method}` } };
    assert.deepEqual(responses.pop(), { jsonrpc: "2.0", id: method, ...expected });
  }
});

test("M02, M03, M06, M09 replay sparse completion packets and stream deltas", () => {
  const { store, threadId, emit, start, complete } = setup();
  const command = { id: "command", type: "commandExecution", command: "node --version" };
  start({ ...command, status: "inProgress" });
  emit("item/commandExecution/outputDelta", { itemId: "command", delta: "v24" });
  complete({ ...command, status: "completed" });

  const patch = (status) => ({ id: status, type: "fileChange", status,
    changes: [{ path: `${status}.txt`, kind: { type: "update" }, diff: "patch" }] });
  for (const status of ["inProgress", "declined", "failed", "completed"]) complete(patch(status));

  const reasoning = { id: "reason", type: "reasoning", summary: [], content: ["private"] };
  start(reasoning);
  emit("item/reasoning/textDelta", { itemId: "reason", delta: "private" });
  emit("item/reasoning/summaryPartAdded", { itemId: "reason", summaryIndex: 0 });
  emit("item/reasoning/summaryTextDelta", { itemId: "reason", delta: "first" });
  emit("item/reasoning/summaryPartAdded", { itemId: "reason", summaryIndex: 1 });
  emit("item/reasoning/summaryTextDelta", { itemId: "reason", delta: "second" });
  complete(reasoning);
  complete({ ...reasoning, id: "empty", summary: ["  "] });

  const plan = { id: "plan", type: "plan", text: "" };
  emit("item/plan/delta", { itemId: "plan", delta: "draft" });
  start(plan);
  assert.equal(store.getThread(threadId).events.at(-1).text, "draft");
  complete({ ...plan, text: "final plan" });
  complete({ id: "tool", type: "mcpToolCall", server: "server", tool: "lookup",
    status: "failed", error: { message: "tool error" }, durationMs: 123 });
  complete({ id: "dynamic", type: "dynamicToolCall", tool: "form", status: "completed",
    contentItems: [{ type: "inputText", text: "tool result" }] });

  const st = store.getThread(threadId);
  const events = Object.fromEntries(st.events.map((event) => [event.id, event]));
  assert.equal(events.command.output, "v24");
  assert.deepEqual(st.changedFiles, ["completed.txt"]);
  assert.equal(store.getTurnDiff(st, "completed.txt").diff, "patch");
  for (const status of ["inProgress", "declined", "failed", "completed"]) assert.equal(events[status].status, status);
  assert.equal(events.reason.status, "completed");
  assert.equal(events.reason.text, "first\n\nsecond");
  assert.equal(events.empty, undefined);
  assert.equal(events.plan.text, "final plan");
  assert.deepEqual([events.tool.kind, events.tool.title, events.tool.status, events.tool.text, events.tool.durationMs],
    ["tool", "server/lookup", "failed", "tool error", 123]);
  assert.deepEqual([events.dynamic.title, events.dynamic.text], ["form", "tool result"]);
});

test("M04, M05 and L02 merge history with concurrent live updates, trim to 400 and rehydrate", async () => {
  const { bridge, store, threadId, turnId, emit } = setup();
  store.ingestThreadSnapshot(snapshot(threadId, []));
  let respond;
  bridge.request = () => new Promise((resolve) => { respond = resolve; });
  const hydration = store.ensureHydrated(threadId);
  const coalesced = store.ensureHydrated(threadId);
  emit("item/agentMessage/delta", { itemId: "shared", delta: "live" });
  emit("item/agentMessage/delta", { itemId: "live-only", delta: "latest" });
  const history = snapshot(threadId, [
    { id: "old-turn", status: "completed", items: Array.from({ length: 420 }, (_, i) => agent(`old-${i}`, "old")) },
    { id: turnId, status: "inProgress", items: [agent("shared", "stale"), agent("incomplete", "work")] },
  ], { status: { type: "active" } });
  respond({ thread: history });
  const st = await hydration;
  assert.equal(await coalesced, st);
  assert.equal(st.events.length, 400);
  assert.equal(st.events[0].id, "old-23");
  assert.deepEqual(st.events.slice(-3).map(({ id, text, status }) => [id, text, status]), [
    ["shared", "live", "inProgress"], ["incomplete", "work", "inProgress"], ["live-only", "latest", "inProgress"],
  ]);
  assert.equal(st.activeTurnId, turnId);
  const generation = store.generation(st);
  assert.deepEqual(
    Object.entries(await store.summarizeForModelAsync(st, 3)).filter(([key]) => key.startsWith("last_message")),
    [["last_message", "lat"], ["last_message_total_chars", 6], ["last_message_truncated", true]],
  );
  bridge.request = async () => ({ thread: history });
  await store.ensureHydrated(threadId);
  assert.equal(store.generation(st), generation);

  st.subscribed = true;
  const newer = snapshot(threadId, [...history.turns, { id: "new-turn", status: "completed", items: [agent("final", "new")] }],
    { updatedAt: 3 });
  store.ingestThreadSnapshot(newer);
  bridge.request = async () => ({ thread: newer });
  await store.ensureHydrated(threadId);
  assert.notEqual(store.generation(st), generation);
  assert.equal(st.hydratedUpdatedAt, 3);
  assert.equal(st.activeTurnId, null);
  assert.equal((await store.summarizeForModelAsync(st)).last_message, "new");
});

test("M07 preserves live threads and waiters and bounds idle history", async () => {
  const { store } = setup();
  const now = Date.now();
  const old = Math.floor(now / 1000) - 1000;
  store.getOrCreateThread("temporary", { ephemeral: true, updatedAt: old });
  store.getOrCreateThread("running", { status: "running", ephemeral: true, updatedAt: old });
  store.getOrCreateThread("waiting", { status: "running", activeTurnId: "target", updatedAt: old });
  const done = store.waitForTurn("waiting", 300, "target");
  const alsoDone = store.waitForTurn("waiting", 300);
  for (let i = 0; i < 100; i++) store.getOrCreateThread(`history-${i}`, { updatedAt: old + i });
  store.getThread("history-0");
  store.pruneThreads(now);
  assert.equal(store.getThread("temporary"), undefined);
  for (const id of ["running", "waiting", "history-0", "history-99"]) assert.ok(store.getThread(id));
  assert.equal(Array.from({ length: 100 }, (_, i) => store.getThread(`history-${i}`)).filter(Boolean).length, 80);
  store.removeThread("waiting");
  await beforeDeadline(async () => assert.deepEqual(await Promise.all([done, alsoDone]), ["removed", "removed"]));
});

async function beforeDeadline(action, ms = 500) {
  const abort = new AbortController();
  try {
    return await Promise.race([action(), delay(ms, undefined, { signal: abort.signal }).then(() => {
      assert.fail(`Expected the operation to finish within ${ms} ms`);
    })]);
  } finally {
    abort.abort();
  }
}

test("P0-2 late error is recorded on A while B continues", async () => {
  const { store, threadId, emit } = setup();
  store.recordTurnStart(threadId, "A");
  store.recordTurnStart(threadId, "B");
  const done = store.waitForTurn(threadId, 300, "B");
  emit("error", { turnId: "A", error: { message: "old error" }, willRetry: false });
  const st = store.getThread(threadId);
  assert.deepEqual([st.status, st.activeTurnId, st.lastError], ["running", "B", null]);
  assert.equal(st.events.at(-1).turnId, "A");
  assert.equal(st.events.at(-1).text, "old error");
  emit("error", { turnId: "B", error: { message: "current error" }, willRetry: false });
  assert.deepEqual([st.status, st.activeTurnId, st.lastError], ["failed", null, "current error"]);
  await beforeDeadline(async () => assert.equal(await done, "completed"));
});

test("P1-1 disconnect settles local waiters while external history keeps polling", async () => {
  const { bridge, store } = setup();
  const local = store.getOrCreateThread("local", { status: "running", activeTurnId: "local-turn" });
  local.subscribed = true;
  let reads = 0;
  bridge.request = async () => {
    if (++reads === 2) {
      bridge.emit("disconnected", "lost during poll");
      throw new Error("lost during poll");
    }
    return { thread: snapshot("external", [{ id: "external-turn",
      status: reads === 3 ? "completed" : "inProgress", items: [] }],
    { status: { type: reads === 3 ? "idle" : "active" } }) };
  };
  const external = await store.ensureHydrated("external");
  const externalWait = store.waitForTurn(external.id, 5, "external-turn");
  const localWait = store.waitForTurn(local.id, 300, "local-turn");
  bridge.emit("disconnected", "lost connection");
  await beforeDeadline(async () => assert.equal(await localWait, "disconnected"));
  assert.deepEqual([local.subscribed, local.status, local.activeTurnId, local.lastError],
    [false, "failed", null, "lost connection"]);
  assert.deepEqual([external.status, external.activeTurnId, external.lastError], ["running", "external-turn", null]);
  await beforeDeadline(async () => assert.equal(await externalWait, "completed"), 4000);
  assert.equal(reads, 3);
  assert.equal(external.status, "idle");
});

test("P1-2 bridge isolates malformed notifications and delivers the next valid one", () => {
  const bridge = new CodexAppServerBridge();
  const store = new CodexStateStore(bridge);
  const diagnostics = [];
  bridge.on("stderr", (message) => diagnostics.push(message));
  const send = (method, params) => bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", method, params }));
  send("item/completed", { threadId: "thread", turnId: "turn", item: { id: "bad-message", type: "userMessage" } });
  send("item/completed", { threadId: "thread", turnId: "turn",
    item: { id: "bad-change", type: "fileChange", changes: [null] } });
  send("item/completed", { threadId: "thread", turnId: "turn", item: agent("good", "received") });
  assert.equal(diagnostics.length, 2);
  assert.match(diagnostics[0], /item\/completed[\s\S]*content/);
  assert.match(diagnostics[1], /item\/completed[\s\S]*changes/);
  assert.deepEqual(store.getThread("thread").events.map(({ id, text }) => [id, text]), [["good", "received"]]);
});

test("P1-3 caps UTF-8 streams, file and turn patches, and completed turn history", async () => {
  const { store, threadId, emit, complete } = setup();
  const text = "\u754c".repeat(70000);
  for (const [method, itemId] of [["item/agentMessage/delta", "message"], ["item/plan/delta", "plan"],
    ["item/reasoning/summaryTextDelta", "reason"]]) {
    for (let i = 0; i < 3; i++) emit(method, { itemId, delta: text });
  }
  const st = store.getThread(threadId);
  for (const event of st.events) {
    assert.ok(Buffer.byteLength(event.text) <= 128 * 1024);
    assert.match(event.text, /\[truncated\]/);
    assert.ok(event.text.endsWith(text.slice(-10)));
    assert.doesNotMatch(event.text, /\uFFFD/);
  }
  complete({ id: "file", type: "fileChange", changes: [{ path: "file", kind: "update", diff: text }] });
  assert.ok(Buffer.byteLength(st.events.at(-1).changes[0].diff) <= 8192);
  assert.match(store.getTurnDiff(st, "file", "turn").diff, /\[truncated\]/);
  assert.ok(Buffer.byteLength(store.getTurnDiff(st, "file", "turn").diff) <= 32 * 1024);
  for (let i = 0; i < 200; i++) {
    emit("turn/started", { turn: { id: `turn-${i}` } });
    emit("turn/diff/updated", { turnId: `turn-${i}`, diff: `diff --git a/a b/a\n+${text}\n` });
    store.recordTurnStart(threadId, `next-${i}`);
    emit("turn/completed", { turn: { id: `turn-${i}`, status: "completed" } });
  }
  assert.equal(st.turnDiffs.size, 16);
  assert.equal(store.completedTurns.get(st).size, 128);
  assert.equal(store.getTurnDiff(st, undefined, "turn-0").diff, "");
  const currentDiff = store.getTurnDiff(st, undefined, "turn-199").diff;
  assert.ok(Buffer.byteLength(currentDiff) <= 128 * 1024);
  assert.match(currentDiff, /\[truncated\]/);
});

test("P1-3 rollout scan reads older chunks asynchronously and caches by metadata", async (t) => {
  const { bridge, store, threadId } = setup();
  const file = path.join(scratch, "rollout.jsonl");
  const token = (n) => JSON.stringify({ payload: { type: "token_count", info: { total_token_usage: { input_tokens: n } } } });
  // Put the token record across a 64 KiB boundary, behind an oversized JSONL record.
  await writeFile(file, token(42) + "\n" + "x".repeat(64 * 1024 * 24 - 30));
  bridge.request = async () => ({ thread: snapshot(threadId, [], { path: file }) });
  const fsPromises = fs.promises;
  const originalOpen = fsPromises.open;
  let opens = 0;
  let reads = 0;
  t.mock.method(fsPromises, "open", async (...args) => {
    opens++;
    const handle = await originalOpen(...args);
    const originalRead = handle.read.bind(handle);
    handle.read = (...readArgs) => {
      reads++;
      assert.ok(readArgs[2] <= 64 * 1024);
      return originalRead(...readArgs);
    };
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const first = await store.ensureHydrated(threadId);
    assert.equal(first.tokenUsage.totalInput, 42);
    assert.ok(reads > 16);
    await store.ensureHydrated(threadId, true);
    assert.equal(opens, 1);
    await fsPromises.appendFile(file, "\n" + token(77));
    assert.equal((await store.ensureHydrated(threadId, true)).tokenUsage.totalInput, 77);
    assert.equal(opens, 2);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("M12 waits for an unsubscribed active thread to complete in refreshed history", async () => {
  const { bridge, store, threadId, turnId } = setup();
  let reads = 0;
  bridge.request = async () => {
    const completed = reads++ > 0;
    return { thread: snapshot(threadId, [{ id: turnId, status: completed ? "completed" : "inProgress",
      items: completed ? [agent("final", "done")] : [] }], {
      updatedAt: completed ? 3 : 2, status: { type: completed ? "idle" : "active" },
    }) };
  };
  const st = await store.ensureHydrated(threadId);
  const keepAlive = setTimeout(() => {}, 3000);
  try {
    assert.equal(await store.waitForTurn(threadId, 3), "completed");
    assert.equal(reads, 2);
    assert.equal(st.activeTurnId, null);
    assert.equal((await store.summarizeForModelAsync(st)).last_message, "done");
  } finally {
    clearTimeout(keepAlive);
  }
});

test("round 2.1 isolates empty target messages from older turns", async () => {
  const { bridge, store, threadId } = setup();
  bridge.request = async () => ({ thread: snapshot(threadId, [
    { id: "A", status: "completed", items: [agent("old", "old answer")] },
    { id: "B", status: "inProgress", items: [] },
  ], { status: { type: "active" } }) });
  const st = await store.ensureHydrated(threadId);
  const summary = await store.summarizeForModelAsync(st, 10, "B");
  assert.deepEqual([summary.last_message, summary.last_message_total_chars, summary.last_message_truncated], ["", 0, false]);
  assert.equal((await store.summarizeForModelAsync(st, 10, "A")).last_message, "old answer");
});

test("round 2.2 completion during a pending history poll leaves no trailing poll", async () => {
  const { bridge, store, threadId } = setup();
  const running = snapshot(threadId, [{ id: "turn", status: "inProgress", items: [] }], { status: { type: "active" } });
  let reads = 0;
  let pollStarted;
  const started = new Promise((resolve) => { pollStarted = resolve; });
  let releasePoll;
  bridge.request = async () => {
    if (++reads === 2) return new Promise((resolve) => {
      releasePoll = resolve;
      pollStarted();
    });
    return { thread: running };
  };
  await store.ensureHydrated(threadId);
  const keepAlive = setTimeout(() => {}, 4000);
  try {
    const waiting = store.waitForTurn(threadId, 3);
    await started;
    store.ingestThreadSnapshot(snapshot(threadId, [], { updatedAt: 3, status: { type: "idle" } }));
    assert.equal(await waiting, "completed");
    releasePoll({ thread: running });
    await delay(1200);
    assert.equal(reads, 2);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("round 2.3 newer terminal list snapshots clear stale active turns only on external threads", async () => {
  const { bridge, store, threadId } = setup();
  const turns = [{ id: "external-turn", status: "inProgress", items: [] }];
  const external = snapshot(threadId, turns, { status: { type: "active" } });
  const local = { ...external, id: "local" };
  let listed = [];
  bridge.request = async (method) => method === "thread/read" ? { thread: external } : { data: listed };
  const st = await store.ensureHydrated(threadId);
  store.ingestSubscribedThread(local);
  listed = [snapshot(threadId, [], { updatedAt: 1 }), snapshot("local", [], { updatedAt: 3 })];
  await store.syncThreadList();
  assert.equal(st.activeTurnId, "external-turn");
  assert.equal(store.getThread("local").activeTurnId, "external-turn");
  for (const [type, expected] of [["idle", "idle"], ["systemError", "failed"], ["notLoaded", "notLoaded"]]) {
    const id = `external-${type}`;
    store.getOrCreateThread(id, { status: "running", activeTurnId: "stale", updatedAt: 2 });
    listed = [snapshot(id, [], { updatedAt: 3, status: { type } })];
    await store.syncThreadList();
    assert.deepEqual([store.getThread(id).status, store.getThread(id).activeTurnId], [expected, null]);
  }
});

test("round 2.4 collaboration tools retain agent summaries from streaming and history", async () => {
  const { bridge, store, threadId, turnId, start, complete } = setup();
  const item = { id: "agent-tool", type: "collabAgentToolCall", tool: "wait", agentsStates: {} };
  start({ ...item, status: "inProgress" });
  assert.equal(store.getThread(threadId).events[0].status, "inProgress");
  complete({ ...item, status: "completed", agentsStates: { agent: { status: "completed", message: "Agent finished" } } });
  const failed = { ...item, id: "failed-agent", status: "failed", error: { message: "Agent failed" } };
  const declined = { ...item, id: "declined-agent", status: "declined" };
  bridge.request = async () => ({ thread: snapshot(threadId, [{ id: turnId, status: "completed", items: [item, failed, declined] }]) });
  const st = await store.ensureHydrated(threadId);
  assert.deepEqual(st.events.map(({ kind, status, title, text }) => [kind, status, title, text]), [
    ["tool", "completed", "wait", "Agent finished"],
    ["tool", "failed", "wait", "Agent failed"],
    ["tool", "declined", "wait", undefined],
  ]);
});

test("round 2.5 per-file turn diffs preserve CRLF and trailing context whitespace", () => {
  const { store, threadId, turnId, emit } = setup();
  const a = "diff --git a/a.txt b/a.txt\r\n-path\r\n+changed  \r\n \r\n";
  const b = "diff --git a/b.txt b/b.txt\r\n-second\r\n+edited \r\n   ";
  emit("turn/diff/updated", { turnId, diff: a + b });
  const st = store.getThread(threadId);
  assert.equal(store.getTurnDiff(st, "a.txt").diff, a);
  assert.equal(store.getTurnDiff(st, "b.txt").diff, b);
});

test("M10 orders Windows native candidates and skips wrappers and denied paths", { skip: process.platform !== "win32" }, async (t) => {
  const { findCodexCandidates, findCodexExe } = await load("codex-locator");
  const wrapper = path.join(scratch, "codex.cmd");
  const exe = path.join(scratch, "codex.exe");
  const denied = path.join(scratch, "denied");
  const storePath = path.join(scratch, "OpenAI.Codex_99.0_");
  const storeExe = path.join(storePath, "app", "resources", "codex.exe");
  await mkdir(path.dirname(storeExe), { recursive: true });
  await Promise.all([writeFile(wrapper, "@exit /b 1"), writeFile(exe, ""), writeFile(storeExe, "")]);
  const original = process.env.CODEX_CLI_PATH;
  const originalPath = process.env.Path;
  const statSync = fs.statSync;
  t.mock.method(fs, "statSync", (candidate, ...args) => {
    if (candidate === path.join(denied, "codex.exe")) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return statSync(candidate, ...args);
  });
  t.mock.method(childProcess, "execFileSync", () => storePath);
  syncBuiltinESMExports();
  process.env.CODEX_CLI_PATH = wrapper;
  process.env.Path = [denied, scratch].join(path.delimiter);
  try {
    assert.equal(findCodexExe(), exe);
    assert.deepEqual(findCodexCandidates().slice(0, 2), [exe, storeExe]);
    process.env.CODEX_CLI_PATH = storeExe;
    assert.deepEqual(findCodexCandidates().slice(0, 2), [storeExe, exe]);
    process.env.CODEX_CLI_PATH = wrapper;
    process.env.Path = denied;
    assert.equal(findCodexExe(), storeExe);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (original === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = original;
    process.env.Path = originalPath;
  }
});

test("round 2.6 bridge retries spawn and handshake failures and prefers the successful path on reconnect", async (t) => {
  const dirs = await Promise.all(["explicit", "refused", "working"].map((name) => mkdtemp(path.join(scratch, name))));
  const files = dirs.map((directory) => path.join(directory, process.platform === "win32" ? "codex.exe" : "codex"));
  await Promise.all(files.map((file) => writeFile(file, "", { mode: 0o755 })));
  const pathKey = process.platform === "win32" ? "Path" : "PATH";
  const oldPath = process.env[pathKey];
  const oldOverride = process.env.CODEX_CLI_PATH;
  process.env[pathKey] = dirs.slice(1).join(path.delimiter);
  process.env.CODEX_CLI_PATH = files[0];
  const attempts = [];
  const children = [];
  t.mock.method(childProcess, "execFileSync", () => "");
  t.mock.method(childProcess, "spawn", (exe) => {
    attempts.push(exe);
    if (exe === files[0]) throw Object.assign(new Error("spawn denied"), { code: "EACCES" });
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => {
      child.exitCode = 1;
      child.emit("close", 1, null);
    };
    child.stdin.on("data", (line) => {
      const { method, id } = JSON.parse(line);
      if (method !== "initialize") return;
      const payload = exe === files[1] ? { error: { code: -32000, message: "handshake denied" } } :
        { result: { userAgent: "replay" } };
      queueMicrotask(() => child.stdout.write(JSON.stringify({ id, ...payload }) + "\n"));
    });
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  const bridge = new CodexAppServerBridge();
  try {
    await Promise.all([bridge.ensureStarted(), bridge.ensureStarted()]);
    assert.deepEqual(attempts, files);
    assert.equal(children[0].exitCode, 1);
    assert.deepEqual(bridge.getStatus(), { connected: true, codexExe: files[2], userAgent: "replay", lastError: null });
    children[1].kill();
    await bridge.ensureStarted();
    assert.deepEqual(attempts, [...files, files[2]]);
  } finally {
    bridge.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (oldOverride === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = oldOverride;
    if (oldPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = oldPath;
  }
});

test("round 2.7 a linked entry path starts the actual MCP stdio server", async () => {
  const target = path.join(scratch, "entry");
  const link = path.join(scratch, "linked-entry");
  await mkdir(target);
  await copyFile(path.join(scratch, "index.mjs"), path.join(target, "index.mjs"));
  await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "linked-entry-test", version: "1" },
  } };
  const input = path.join(scratch, "linked-entry.in");
  const output = path.join(scratch, "linked-entry.out");
  await writeFile(input, JSON.stringify(init) + "\n");
  const stdin = await open(input, "r");
  const stdout = await open(output, "w");
  try {
    childProcess.execFileSync(process.execPath, [path.join(link, "index.mjs")], {
      stdio: [stdin.fd, stdout.fd, "inherit"], timeout: 10000, windowsHide: true,
    });
  } finally {
    await Promise.all([stdin.close(), stdout.close()]);
  }
  assert.equal(JSON.parse(await readFile(output, "utf8")).result.serverInfo.name, "codex-collab");
});

test("M08, M11–M13, L01–L02 and U05 through real MCP tool calls", async (t) => {
  const { bridge, server } = await load("index");
  const stateDir = path.join(homedir(), ".gemini", "state", "codex-collab");
  const mkdirSync = fs.mkdirSync;
  const appendFileSync = fs.appendFileSync;
  t.mock.method(fs, "mkdirSync", (directory, ...args) => mkdirSync(directory === stateDir ? scratch : directory, ...args));
  t.mock.method(fs, "appendFileSync", (file, ...args) =>
    appendFileSync(file === path.join(stateDir, "sessions.jsonl") ? path.join(scratch, "sessions.jsonl") : file, ...args));
  installReplay(bridge);
  const [transport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "replay", version: "1.0.0" });
  await client.connect(transport);
  async function call(name, args = {}) {
    const res = await client.callTool({ name, arguments: args });
    assert.ok(!res.isError, res.content[0]?.text);
    return res.structuredContent;
  }
  try {
    const dashboard = await call("app_get_dashboard");
    assert.equal(dashboard.rateLimitsError, null);
    const list = await call("codex_list_tasks");
    assert.match(list.rateLimitsError, /test quota failure/);
    assert.deepEqual(list.rateLimits, dashboard.rateLimits);
    const degraded = await call("app_get_dashboard");
    assert.match(degraded.rateLimitsError, /test quota failure/);
    assert.deepEqual(degraded.threads, dashboard.threads);

    const thread_id = "history";
    const summary = await call("codex_wait_task", { thread_id });
    assert.deepEqual([summary.target_turn_id, summary.wait_outcome], ["historical-turn", "completed"]);
    assert.equal(summary.last_message.length, 24000);
    assert.equal(summary.last_message_total_chars, 30000);
    assert.equal(summary.last_message_truncated, true);
    const custom = await call("codex_wait_task", { thread_id, max_message_chars: 40000 });
    assert.equal(custom.last_message.length, 30000);
    assert.equal(custom.last_message_truncated, false);
    const oversized = await client.callTool({ name: "codex_wait_task", arguments: { thread_id, max_message_chars: 100001 } });
    assert.equal(oversized.isError, true);

    const full = await call("app_get_thread_detail", { thread_id });
    assert.equal(full.fullSync, true);
    assert.deepEqual(full.retainedEventIds, ["final"]);
    const cursor = { thread_id, generation: full.generation, after_seq: full.latestSeq };
    const incremental = await call("app_get_thread_detail", cursor);
    assert.equal(incremental.fullSync, false);
    assert.deepEqual(incremental.events, []);
    assert.equal((await call("app_get_thread_detail", { ...cursor, after_seq: 0 })).fullSync, true);
    assert.equal((await call("app_get_thread_detail", { ...cursor, generation: "stale" })).fullSync, true);
    const steer = await call("codex_steer_task", { thread_id: "external", instruction: "continue" });
    assert.equal(steer.turn_id, "external-turn");
    const refreshed = await call("app_get_thread_detail", cursor);
    assert.equal(refreshed.fullSync, true);
    assert.deepEqual(refreshed.retainedEventIds, ["final", "second"]);

    const args = { cwd: scratch, role: "plan", prompt: "start", ephemeral: true, title: "Task" };
    const started = await client.callTool({ name: "codex_start_task", arguments: args });
    assert.deepEqual(JSON.parse(started.content[0].text), {
      thread_id: "fresh", turn_id: "first-turn", title: "Task", role: "plan",
      model: "gpt-6.2-astra", effort: "high", sandbox: "read-only", status: "running",
    });
    const diff = await call("app_get_file_diff", { thread_id: "fresh", file_path: "example.txt" });
    assert.deepEqual(Object.keys(diff).sort(), ["all_changed_files", "diff", "file_path", "source", "thread_id", "turn_id"]);
    assert.deepEqual([diff.source, diff.turn_id, diff.all_changed_files], ["turn", "first-turn", ["example.txt"]]);
    assert.match(diff.diff, /\+new/);
    const conflict = await client.callTool({ name: "codex_review", arguments: { cwd: scratch, base: "main", prompt: "custom" } });
    assert.equal(conflict.isError, true);
    assert.match(conflict.content[0].text, /互斥/);
    const review = await call("codex_review", { cwd: scratch, base: "main" });
    assert.deepEqual(review.review_target, { type: "baseBranch", branch: "main" });
    assert.equal(review.last_message, "review result");
    assert.deepEqual(await call("app_get_file_diff", { thread_id }), {
      thread_id, file_path: null, diff: "", source: "none", turn_id: null, all_changed_files: [],
    });
    const firstTurn = { thread_id: "fresh", file_path: "example.txt", turn_id: "first-turn" };
    assert.deepEqual(await call("app_get_file_diff", firstTurn), diff);
    for (const turn_id of ["review-turn", "missing", ""]) {
      assert.deepEqual(await call("app_get_file_diff", { ...firstTurn, turn_id }), {
        ...firstTurn, turn_id, diff: "", source: "none", all_changed_files: ["example.txt"],
      });
    }
    assert.equal((await call("app_get_file_diff", { thread_id: "fresh" })).turn_id, null);
    // R2-P0-2: source="git" bypasses turn cache and queries workspace git directly
    assert.deepEqual(await call("app_get_file_diff", { thread_id: "fresh", file_path: "example.txt", source: "git" }), {
      thread_id: "fresh", file_path: "example.txt", diff: "", source: "none", turn_id: null, all_changed_files: ["example.txt"],
    });
    assert.deepEqual(await call("app_get_file_diff", { thread_id: "fresh", source: "git" }), {
      thread_id: "fresh", file_path: null, diff: "", source: "none", turn_id: null, all_changed_files: ["example.txt"],
    });
    // R2-P1-1: codex_review archived while waiting AND archived before review/start resolves
    {
      const prevReq = bridge.request;
      bridge.request = async (method, params) => {
        if (method === "review/start") {
          setTimeout(() => bridge.emit("notification", { method: "thread/archived", params: { threadId: params.threadId } }), 20);
          return { turn: { id: "review-archived-turn", status: "inProgress", items: [] } };
        }
        return prevReq(method, params);
      };
      try {
        await beforeDeadline(async () => {
          const archivedReview = await call("codex_review", { cwd: scratch, base: "main", wait_seconds: 300 });
          assert.deepEqual(
            [archivedReview.status, archivedReview.wait_outcome, archivedReview.target_turn_id],
            ["removed", "removed", "review-archived-turn"]
          );
        });
      } finally {
        bridge.request = prevReq;
      }

      // Archive BEFORE review/start resolves must not resurrect thread
      let preArchiveId = null;
      bridge.request = async (method, params) => {
        if (method === "review/start") {
          preArchiveId = params.threadId;
          bridge.emit("notification", { method: "thread/archived", params: { threadId: params.threadId } });
          return { turn: { id: "review-pre-archived", status: "inProgress", items: [] } };
        }
        return prevReq(method, params);
      };
      try {
        const preArchived = await call("codex_review", { cwd: scratch, base: "main", wait_seconds: 300 });
        assert.deepEqual(
          [preArchived.status, preArchived.wait_outcome, preArchived.target_turn_id],
          ["removed", "removed", "review-pre-archived"]
        );
        assert.ok(preArchiveId);
      } finally {
        bridge.request = prevReq;
      }
    }
    // R2-P0-2: explicit source="turn" without turn_id does not fall back to an older turn
    {
      bridge.emit("notification", {
        method: "turn/started",
        params: { threadId: "fresh", turn: { id: "second-turn", status: "inProgress", items: [] } },
      });
      bridge.emit("notification", {
        method: "turn/diff/updated",
        params: { threadId: "fresh", turnId: "second-turn", diff: "diff --git a/other.txt b/other.txt\n--- a/other.txt\n+++ b/other.txt\n@@ -1 +1 @@\n-a\n+b\n" },
      });
      const turnOnly = await call("app_get_file_diff", { thread_id: "fresh", file_path: "example.txt", source: "turn" });
      assert.deepEqual([turnOnly.diff, turnOnly.source, turnOnly.turn_id], ["", "none", "second-turn"]);
    }
    await call("codex_start_task", args);
    const waiting = call("codex_wait_task", { thread_id: "fresh", wait_seconds: 300 });
    // Let the wait handler register before archiving through a separate MCP request.
    await delay(0);
    await call("app_thread_action", { thread_id: "fresh", action: "archive" });
    await beforeDeadline(async () => {
      const { status, wait_outcome, target_turn_id } = await waiting;
      assert.deepEqual([status, wait_outcome, target_turn_id], ["removed", "removed", "first-turn"]);
    });

    const external = "external";
    const originalRequest = bridge.request;
    let externalTurn = "B";
    let externalStatus = "active";
    let externalReads = 0;
    const actions = [];
    bridge.request = async (method, params) => {
      if (params?.threadId !== external) return originalRequest(method, params);
      if (method === "thread/read") {
        externalReads++;
        return { thread: snapshot(external, [
          { id: "A", status: "completed", items: [agent("old", "old answer")] },
          { id: externalTurn, status: externalStatus === "idle" ? "completed" : "inProgress", items: [] },
        ], { status: { type: externalStatus } }) };
      }
      actions.push([method, params.expectedTurnId ?? params.turnId]);
      return { turnId: params.expectedTurnId ?? params.turnId };
    };
    const keepAlive = setTimeout(() => {}, 3000);
    try {
      const pending = await call("codex_wait_task", { thread_id: external, wait_seconds: 1 });
      assert.deepEqual([pending.target_turn_id, pending.wait_outcome, pending.last_message], ["B", "timeout", ""]);
      externalTurn = "C";
      await call("codex_steer_task", { thread_id: external, instruction: "use the latest turn" });
      externalTurn = "D";
      await call("codex_interrupt_task", { thread_id: external });
      externalTurn = "E";
      await call("app_interrupt_thread", { thread_id: external });
      externalStatus = "idle";
      const terminal = await client.callTool({ name: "app_interrupt_thread", arguments: { thread_id: external } });
      assert.equal(terminal.isError, true);
      assert.deepEqual(actions, [["turn/steer", "C"], ["turn/interrupt", "D"], ["turn/interrupt", "E"]]);
      assert.equal(externalReads, 5);
    } finally {
      clearTimeout(keepAlive);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("R2-P0-3 cold ensureHydrated and in-flight thread/list never resurrect removed threads (including RPC rejection)", async () => {
  let releaseRead;
  const bridge = Object.assign(new EventEmitter(), {
    request: () => new Promise((resolve) => {
      releaseRead = () => resolve({
        thread: snapshot("cold", [{ id: "T", status: "inProgress", items: [] }], { status: { type: "active" } }),
      });
    }),
  });
  const store = new CodexStateStore(bridge);
  assert.equal(store.getThread("cold"), undefined);
  const hydrating = store.ensureHydrated("cold");
  store.removeThread("cold");
  releaseRead();
  await assert.rejects(() => hydrating, (err) => err instanceof ThreadRemovedError);
  assert.equal(store.getThread("cold"), undefined);

  // RPC rejection after archive also resolves as ThreadRemovedError
  let rejectRead;
  bridge.request = () => new Promise((_, reject) => {
    rejectRead = () => reject(new Error("thread not found"));
  });
  const failingHydration = store.ensureHydrated("cold-err");
  store.removeThread("cold-err");
  rejectRead();
  await assert.rejects(() => failingHydration, (err) => err instanceof ThreadRemovedError);
  assert.equal(store.getThread("cold-err"), undefined);

  // In-flight thread/list response must not resurrect a thread archived mid-request
  let releaseList;
  bridge.request = () => new Promise((resolve) => {
    releaseList = () => resolve({
      data: [
        snapshot("gone", [], { status: { type: "active" } }),
        snapshot("alive", [], { status: { type: "idle" } }),
      ],
    });
  });
  const listing = store.syncThreadList();
  store.removeThread("gone");
  releaseList();
  const listResult = await listing;
  assert.equal(store.getThread("gone"), undefined);
  assert.deepEqual(listResult.map((t) => t.id), ["alive"]);
});

test("R2-P0-4 turn/completed ledger is idempotent across duplicates and still records when snapshot arrived first", async () => {
  const originalAppend = fs.appendFileSync;
  const originalMkdir = fs.mkdirSync;
  const ledgerWrites = [];
  fs.mkdirSync = () => undefined;
  fs.appendFileSync = (filePath, data) => {
    if (String(filePath).endsWith("sessions.jsonl")) ledgerWrites.push(JSON.parse(String(data).trim()));
  };
  syncBuiltinESMExports();
  try {
    const bridge = Object.assign(new EventEmitter(), { request: async () => ({}) });
    const store = new CodexStateStore(bridge);
    const st = store.getOrCreateThread("dup");
    st.subscribed = true;
    store.recordTurnStart("dup", "A");
    bridge.emit("notification", { method: "turn/completed", params: { threadId: "dup", turn: { id: "A", status: "completed" } } });
    store.recordTurnStart("dup", "B");
    bridge.emit("notification", { method: "turn/completed", params: { threadId: "dup", turn: { id: "B", status: "completed" } } });
    assert.equal(store.getTargetTurnId(st), "B");
    assert.equal(st.turnCount, 2);
    assert.equal(ledgerWrites.length, 2);

    // Replay stale duplicate completion for turn A
    bridge.emit("notification", { method: "turn/completed", params: { threadId: "dup", turn: { id: "A", status: "failed", error: { message: "stale" } } } });
    assert.equal(store.getTargetTurnId(st), "B");
    assert.equal(st.turnCount, 2);
    assert.equal(st.status, "idle");
    assert.equal(ledgerWrites.length, 2);

    // Snapshot with completed B arrives BEFORE first live turn/completed(B): first live completion still writes ledger once, duplicate writes zero
    const st2 = store.getOrCreateThread("snap-first");
    st2.subscribed = true;
    store.recordTurnStart("snap-first", "B1");
    store.ingestSubscribedThread(snapshot("snap-first", [{ id: "B1", status: "completed", items: [] }], { status: { type: "idle" } }));
    bridge.emit("notification", { method: "turn/completed", params: { threadId: "snap-first", turn: { id: "B1", status: "completed" } } });
    assert.equal(ledgerWrites.length, 3);
    bridge.emit("notification", { method: "turn/completed", params: { threadId: "snap-first", turn: { id: "B1", status: "completed" } } });
    assert.equal(ledgerWrites.length, 3);
  } finally {
    fs.appendFileSync = originalAppend;
    fs.mkdirSync = originalMkdir;
    syncBuiltinESMExports();
  }
});

test("R2-P1-2 quoted Git UTF-8, emoji+escape, and space-'b/' paths enter changedFiles and per-file diff index", async () => {
  const bridge = Object.assign(new EventEmitter(), { request: async () => ({}) });
  const store = new CodexStateStore(bridge);
  const st = store.getOrCreateThread("quoted-diff");
  const p1 = 'diff --git "a/\\346\\226\\207.txt" "b/\\346\\226\\207.txt"\n--- "a/\\346\\226\\207.txt"\n+++ "b/\\346\\226\\207.txt"\n@@ -1 +1 @@\n-old\n+new\n';
  const p2 = 'diff --git a/dir b/file.txt b/dir b/file.txt\nindex 111..222 100644\n';
  const p3 = 'diff --git "a/🚀\\t测试.txt" "b/🚀\\t测试.txt"\n--- "a/🚀\\t测试.txt"\n+++ "b/🚀\\t测试.txt"\n@@ -1 +1 @@\n-x\n+y\n';
  bridge.emit("notification", { method: "turn/diff/updated", params: { threadId: "quoted-diff", turnId: "T1", diff: p1 + p2 + p3 } });
  const r1 = store.getTurnDiff(st, "文.txt", "T1");
  assert.deepEqual(r1.changedFiles, ["文.txt", "dir b/file.txt", "🚀\t测试.txt"]);
  assert.equal(r1.diff, p1);
  assert.equal(store.getTurnDiff(st, "dir b/file.txt", "T1").diff, p2);
  assert.equal(store.getTurnDiff(st, "🚀\t测试.txt", "T1").diff, p3);
});

test("R2-P1-4 streaming tail keeps newest suffix after 128 KiB and sparse item/completed preserves truncation metadata", async () => {
  const bridge = Object.assign(new EventEmitter(), { request: async () => ({}) });
  const store = new CodexStateStore(bridge);
  const st = store.getOrCreateThread("big-cjk");
  store.recordTurnStart("big-cjk", "T1");
  const chunk = "中".repeat(10000);
  for (let i = 0; i < 7; i++) {
    bridge.emit("notification", {
      method: "item/agentMessage/delta",
      params: { threadId: "big-cjk", turnId: "T1", itemId: "m1", delta: chunk },
    });
  }
  bridge.emit("notification", {
    method: "item/agentMessage/delta",
    params: { threadId: "big-cjk", turnId: "T1", itemId: "m1", delta: "TAIL" },
  });
  const beforeComplete = await store.summarizeForModelAsync(st, 100000, "T1");
  assert.equal(beforeComplete.last_message_total_chars, 70004);
  assert.equal(beforeComplete.last_message_truncated, true);
  assert.ok(String(beforeComplete.last_message).endsWith("TAIL"));

  // Sparse item/completed without text reuses prior text and MUST keep original char count and truncated=true
  bridge.emit("notification", {
    method: "item/completed",
    params: { threadId: "big-cjk", turnId: "T1", item: { id: "m1", type: "agentMessage" } },
  });
  const afterComplete = await store.summarizeForModelAsync(st, 100000, "T1");
  assert.equal(afterComplete.last_message_total_chars, 70004);
  assert.equal(afterComplete.last_message_truncated, true);
  assert.ok(String(afterComplete.last_message).endsWith("TAIL"));
});
