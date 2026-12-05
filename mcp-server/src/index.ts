import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CodexAppServerBridge } from "./codex-bridge.js";
import { openInCodexDesktop } from "./codex-locator.js";
import {
  CodexStateStore,
  ThreadRemovedError,
  type ThreadSnapshot,
  type ThreadState,
  type WaitOutcome,
} from "./state-store.js";

export const bridge = new CodexAppServerBridge();
const store = new CodexStateStore(bridge);
export const server = new McpServer({ name: "codex-collab", version: "2.0.0" });
const git = promisify(execFile);

const monitorUri = "ui://codex-collab/monitor.html";
const monitorMime = "text/html;profile=mcp-app";
const monitorMeta = { ui: { prefersBorder: false } };
const monitorPath = process.env.CODEX_MONITOR_HTML ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "monitor.html");
const missingMonitor = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Codex Collab</title><p>Codex Collab 尚未构建。</p></html>';
const appOnly = { ui: { visibility: ["app"] } };
const threadId = z.string().min(1);
const roleSchema = z.enum(["plan", "audit", "exec"]);
const effortSchema = z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]);
const sandboxSchema = z.enum(["read-only", "workspace-write", "danger-full-access"]);
const imagesSchema = z.array(z.string()).optional();
const presets = {
  plan: { model: "gpt-6.2-astra", effort: "high", sandbox: "read-only" },
  audit: { model: "gpt-6.2-astra", effort: "high", sandbox: "read-only" },
  exec: { model: "gpt-6.2-sol", effort: "medium", sandbox: "workspace-write" },
} as const;

interface ThreadResponse {
  thread: ThreadSnapshot;
  model: string;
  reasoningEffort?: string | null;
  sandbox: { type: "readOnly" | "workspaceWrite" | "dangerFullAccess" | "externalSandbox" };
}

const sandboxNames = { readOnly: "read-only", workspaceWrite: "workspace-write",
  dangerFullAccess: "danger-full-access", externalSandbox: "external-sandbox" } as const;

interface TurnResponse {
  turn: { id: string };
}

type ReviewTarget = { type: "uncommittedChanges" }
  | { type: "baseBranch"; branch: string }
  | { type: "commit"; sha: string; title?: string }
  | { type: "custom"; instructions: string };

function result(message: string, structuredContent: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: message }], structuredContent };
}

function requireDirectory(cwd: string): void {
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    throw new Error(`工作目录不存在或不是目录：${cwd}`);
  }
}

function input(text: string, images: string[] = []) {
  return [{ type: "text", text }, ...images.map((image) => ({ type: "localImage", path: image }))];
}

type ThreadBase = Pick<ThreadState, "id" | "name" | "preview" | "cwd" | "projectName" | "role" |
  "model" | "effort" | "sandbox" | "status" | "activeTurnId" | "turnCount" | "compactions" |
  "createdAt" | "updatedAt">;

type DashboardThread = ThreadBase & {
  lastInput: number;
  cacheHitPct: number;
  changedFilesCount: number;
};

type ThreadDetail = ThreadBase & Pick<ThreadState, "tokenUsage" | "changedFiles" | "lastError">;

function threadFields(st: ThreadState): ThreadBase {
  const { id, name, preview, cwd, projectName, role, model, effort, sandbox, status,
    activeTurnId, turnCount, compactions, createdAt, updatedAt } = st;
  return { id, name, preview, cwd, projectName, role, model, effort, sandbox, status,
    activeTurnId, turnCount, compactions, createdAt, updatedAt };
}

function jsonResult(data: Record<string, unknown>) {
  return result(JSON.stringify(data, null, 2), data);
}

async function listWithRateLimits(limit?: number, cwd?: string) {
  const [list, quota] = await Promise.allSettled([store.syncThreadList(limit, cwd), store.refreshRateLimits()]);
  if (list.status === "rejected") throw list.reason;
  return { states: list.value, rateLimits: store.getRateLimits(),
    rateLimitsError: quota.status === "fulfilled" ? null : String(quota.reason) };
}

async function steer(id: string, turnId: string, instruction: string, images?: string[]) {
  const event = store.markSteerSent(id, instruction);
  try {
    return await bridge.request<{ turnId: string }>("turn/steer", {
      threadId: id, expectedTurnId: turnId, input: input(instruction, images),
    });
  } catch (error) {
    store.markSteerFailed(id, event);
    throw error;
  }
}

async function activeTurnForAction(id: string) {
  const st = store.getThread(id);
  if (st?.subscribed && st.activeTurnId) return st.activeTurnId;
  return (await store.ensureHydrated(id, !st?.subscribed)).activeTurnId;
}

async function interrupt(id: string) {
  const turnId = await activeTurnForAction(id);
  if (!turnId) throw new Error(`线程 ${id} 当前无运行中的回合。`);
  await bridge.request("turn/interrupt", { threadId: id, turnId });
  return result("已请求中断回合。", { ok: true, thread_id: id });
}

function reviewTarget(base?: string, commit?: string, title?: string, prompt?: string): ReviewTarget {
  if ([base, commit, prompt].filter((value) => value !== undefined).length > 1) {
    throw new Error("base、commit、prompt 互斥，最多只能传一个。");
  }
  if (prompt !== undefined) return { type: "custom", instructions: prompt };
  if (commit !== undefined) return { type: "commit", sha: commit, title };
  if (base !== undefined) return { type: "baseBranch", branch: base };
  return { type: "uncommittedChanges" };
}

async function readGitDiff(cwd: string, filePath?: string): Promise<string> {
  const options = { cwd, timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 };
  try {
    const { stdout } = await git("git", ["rev-parse", "--is-inside-work-tree"], options);
    if (stdout.trim() !== "true") return "";
  } catch (error) {
    const failure = error as Error & { code?: number; stderr?: string };
    if (failure.code === 128 && failure.stderr?.startsWith("fatal: not a git repository")) return "";
    throw error;
  }
  const { stdout } = await git("git", ["-c", "core.quotepath=false", "diff", "HEAD", "--", ...(filePath === undefined ? [] : [filePath])], options);
  return stdout;
}

server.registerResource("codex-monitor", monitorUri, { mimeType: monitorMime, _meta: monitorMeta }, async () => {
  let text: string;
  try {
    text = await readFile(monitorPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    text = missingMonitor;
  }
  return { contents: [{ uri: monitorUri, mimeType: monitorMime, text, _meta: monitorMeta }] };
});

server.registerTool("codex_open_monitor", {
  description: "打开 Codex Collab，可定位到指定线程。",
  inputSchema: { thread_id: z.string().optional() },
  _meta: {
    ui: { resourceUri: monitorUri },
    "com.google.antigravity/ui": {
      entrypoints: [{ type: "aux_pane", title: "Codex Collab" }, { type: "global", title: "Codex Collab" }],
    },
  },
}, async ({ thread_id }) => result("已打开 Codex Collab。", { activeThreadId: thread_id ?? null }));

server.registerTool("codex_start_task", {
  description: "按角色启动 Codex 任务，或在现有线程中启动新回合。",
  inputSchema: {
    role: roleSchema, prompt: z.string().min(1), cwd: z.string().min(1), title: z.string().optional(),
    thread_id: z.string().optional(), model: z.string().optional(), effort: effortSchema.optional(),
    sandbox: sandboxSchema.optional(), fast: z.boolean().optional(), ephemeral: z.boolean().optional(),
    add_dirs: z.array(z.string()).optional(), images: imagesSchema,
  },
}, async (args) => {
  const { role, prompt, cwd, images, add_dirs, thread_id } = args;
  requireDirectory(cwd);
  const defaults = presets[role];
  const model = args.model ?? defaults.model;
  const effort = args.effort ?? defaults.effort;
  const sandbox = args.sandbox ?? defaults.sandbox;
  const serviceTier = args.fast ? "priority" : "default";
  const firstLine = prompt.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  const modelFamily = model.toLowerCase().includes("astra") ? "Astra" : "Sol";
  const title = args.title ?? `${Array.from(firstLine).slice(0, 48).join("")} (${modelFamily})`;
  const config = { approvalPolicy: "never", sandbox, cwd, model, serviceTier };
  const { thread } = thread_id !== undefined
    ? await bridge.request<ThreadResponse>("thread/resume", { threadId: thread_id, ...config })
    : await bridge.request<ThreadResponse>("thread/start", { ...config, ephemeral: Boolean(args.ephemeral) });
  const id = thread.id;
  store.ingestSubscribedThread(thread);
  if (!thread.ephemeral) await bridge.request("thread/name/set", { threadId: id, name: title });
  store.getOrCreateThread(id, { name: title, role, model, effort, sandbox, turnCount: thread.turns.length });
  const { turn } = await bridge.request<TurnResponse>("turn/start", {
    threadId: id, model, effort, cwd, approvalPolicy: "never", serviceTier, input: input(prompt, images),
    ...(sandbox === "workspace-write" && add_dirs?.length ? {
      sandboxPolicy: { type: "workspaceWrite", writableRoots: add_dirs.map((dir) => path.resolve(cwd, dir)) },
    } : {}),
  });
  store.recordTurnStart(id, turn.id);
  return jsonResult({ thread_id: id, turn_id: turn.id, title, role, model, effort, sandbox, status: "running" });
});

async function buildWaitSummary(
  st: ThreadState,
  waitOutcome: WaitOutcome,
  targetTurnId: string | null,
  maxMessageChars?: number
): Promise<Record<string, unknown>> {
  const summary = await store.summarizeForModelAsync(st, maxMessageChars, targetTurnId);
  return {
    ...summary,
    ...(waitOutcome === "removed" ? { status: "removed", active_turn_id: null } : {}),
    target_turn_id: targetTurnId,
    wait_outcome: waitOutcome,
  };
}

server.registerTool("codex_wait_task", {
  description: "等待 Codex 回合结束并返回任务摘要。",
  inputSchema: { thread_id: threadId, wait_seconds: z.number().int().min(1).max(300).optional(),
    max_message_chars: z.number().int().min(1).max(100000).optional() },
}, async ({ thread_id, wait_seconds, max_message_chars }) => {
  let st: ThreadState;
  try {
    st = await store.ensureHydrated(thread_id);
  } catch (error) {
    if (error instanceof ThreadRemovedError) {
      return jsonResult({
        thread_id,
        status: "removed",
        active_turn_id: null,
        target_turn_id: null,
        wait_outcome: "removed",
      });
    }
    throw error;
  }
  const targetTurnId = store.getTargetTurnId(st);
  const waitOutcome = await store.waitForTurn(thread_id, wait_seconds ?? 120, targetTurnId);
  return jsonResult(await buildWaitSummary(st, waitOutcome, targetTurnId, max_message_chars));
});

server.registerTool("codex_steer_task", {
  description: "向正在运行的 Codex 回合发送补充指令。",
  inputSchema: { thread_id: threadId, instruction: z.string().min(1), images: imagesSchema },
}, async ({ thread_id, instruction, images }) => {
  const turnId = await activeTurnForAction(thread_id);
  if (!turnId) throw new Error(`线程 ${thread_id} 当前无运行中的回合。请调用 codex_start_task 并传入 thread_id 启动新回合。`);
  const turn = await steer(thread_id, turnId, instruction, images);
  return result("已发送补充指令。", { ok: true, thread_id, turn_id: turn.turnId });
});

server.registerTool("codex_interrupt_task", {
  description: "请求中断当前 Codex 回合。",
  inputSchema: { thread_id: threadId },
}, async ({ thread_id }) => interrupt(thread_id));

server.registerTool("codex_review", {
  description: "在临时只读线程中审查工作区、分支、提交或自定义目标。",
  inputSchema: {
    cwd: z.string().min(1), base: z.string().optional(), commit: z.string().optional(), title: z.string().optional(),
    prompt: z.string().optional(), model: z.string().optional(), effort: effortSchema.optional(),
    wait_seconds: z.number().int().min(5).max(300).optional(),
  },
}, async ({ cwd, base, commit, title, prompt, model = "gpt-6.2-sol", effort = "high", wait_seconds }) => {
  const target = reviewTarget(base, commit, title, prompt);
  requireDirectory(cwd);
  const sandbox = "read-only";
  const { thread } = await bridge.request<ThreadResponse>("thread/start", {
    cwd, model, sandbox, ephemeral: true, approvalPolicy: "never", config: { model_reasoning_effort: effort },
  });
  const st = store.ingestSubscribedThread(thread);
  store.getOrCreateThread(st.id, { name: title ?? "代码审查", role: "audit", model, effort, sandbox });
  const { turn } = await bridge.request<TurnResponse>("review/start", { threadId: thread.id, target });
  if (store.getThread(thread.id) !== st) {
    return jsonResult({ ...(await buildWaitSummary(st, "removed", turn.id)), review_target: target });
  }
  store.recordTurnStart(thread.id, turn.id);
  const waitOutcome = await store.waitForTurn(thread.id, wait_seconds ?? 180, turn.id);
  return jsonResult({ ...(await buildWaitSummary(st, waitOutcome, turn.id)), review_target: target });
});

server.registerTool("codex_list_tasks", {
  description: "列出最近的 Codex 线程和账号剩余额度。",
  inputSchema: { cwd: z.string().optional(), limit: z.number().int().min(1).max(100).optional() },
}, async ({ cwd, limit = 20 }) => {
  const { states, rateLimits, rateLimitsError } = await listWithRateLimits(limit, cwd);
  const threads = states.map(({ id, name, preview, cwd, role, model, status, activeTurnId, updatedAt }) => ({
    thread_id: id, title: name || preview, cwd, role, model, status, active_turn_id: activeTurnId, updated_at: updatedAt,
  }));
  return jsonResult({ threads, rateLimits, rateLimitsError });
});

server.registerTool("app_get_dashboard", {
  description: "读取监控面板的线程列表、连接状态与额度。",
  inputSchema: { search: z.string().optional(), status_filter: z.enum(["all", "running"]).optional() },
  _meta: appOnly,
}, async ({ search, status_filter }) => {
  const { states, rateLimits, rateLimitsError } = await listWithRateLimits();
  const query = search?.trim().toLowerCase() ?? "";
  const threads = states
    .filter((st) => status_filter !== "running" || st.status === "running")
    .filter((st) => [st.id, st.name, st.preview, st.cwd, st.projectName].some((field) => field.toLowerCase().includes(query)))
    .map((st) => ({ ...threadFields(st), lastInput: st.tokenUsage.lastInput,
      cacheHitPct: st.tokenUsage.cacheHitPct, changedFilesCount: store.getTurnDiff(st).changedFiles.length } satisfies DashboardThread));
  return result("已读取监控面板。", { bridge: bridge.getStatus(), rateLimits, rateLimitsError, threads, serverTimeMs: Date.now() });
});

server.registerTool("app_get_thread_detail", {
  description: "读取指定线程的详情和时间线。",
  inputSchema: { thread_id: threadId, after_seq: z.number().optional(), generation: z.string().optional() },
  _meta: appOnly,
}, async ({ thread_id, after_seq = 0, generation }) => {
  const st = await store.ensureHydrated(thread_id);
  const currentGeneration = store.generation(st);
  const fullSync = !(Number.isInteger(after_seq) && after_seq > 0) || generation !== currentGeneration;
  const events = fullSync ? st.events : st.events.filter((event) => event.seq > after_seq);
  const latestSeq = st.events.reduce((latest, event) => Math.max(latest, event.seq), 0);
  const thread = { ...threadFields(st), tokenUsage: st.tokenUsage,
    changedFiles: store.getTurnDiff(st).changedFiles, lastError: st.lastError } satisfies ThreadDetail;
  return result("已读取线程详情。", { thread, events, fullSync, latestSeq, generation: currentGeneration,
    retainedEventIds: st.events.map((event) => event.id), rateLimits: store.getRateLimits() });
});

server.registerTool("app_get_file_diff", {
  description: "读取线程的文件差异或 Git 工作区差异。",
  inputSchema: {
    thread_id: threadId,
    file_path: z.string().optional(),
    turn_id: z.string().optional(),
    source: z.enum(["auto", "turn", "git"]).optional(),
  },
  _meta: appOnly,
}, async ({ thread_id, file_path, turn_id, source = "auto" }) => {
  const st = await store.ensureHydrated(thread_id);
  if (source === "git") {
    const diff = st.cwd ? await readGitDiff(st.cwd, file_path) : "";
    return result("已读取工作区差异。", {
      thread_id,
      file_path: file_path ?? null,
      diff,
      source: diff ? "git" : "none",
      turn_id: null,
      all_changed_files: store.getTurnDiff(st).changedFiles,
    });
  }
  if (source === "turn" || turn_id !== undefined) {
    const exactTurnId = turn_id ?? store.getTargetTurnId(st) ?? "";
    const turn = store.getTurnDiff(st, file_path, exactTurnId);
    const diff = turn.diff;
    return result("已读取文件差异。", {
      thread_id,
      file_path: file_path ?? null,
      diff,
      source: diff ? "turn" : "none",
      turn_id: turn_id ?? (diff ? turn.turnId : exactTurnId || null),
      all_changed_files: turn.changedFiles,
    });
  }
  const turn = store.getTurnDiff(st, file_path);
  const diff = turn.diff || (st.cwd ? await readGitDiff(st.cwd, file_path) : "");
  const resolvedSource = turn.diff ? "turn" : diff ? "git" : "none";
  return result("已读取文件差异。", {
    thread_id,
    file_path: file_path ?? null,
    diff,
    source: resolvedSource,
    turn_id: turn.diff ? turn.turnId : null,
    all_changed_files: turn.changedFiles,
  });
});

server.registerTool("app_steer_thread", {
  description: "向运行中的回合发送指令，或恢复线程并开启新回合。",
  inputSchema: { thread_id: threadId, instruction: z.string().min(1) },
  _meta: appOnly,
}, async ({ thread_id, instruction }) => {
  const st = await store.ensureHydrated(thread_id);
  if (st.activeTurnId) {
    const turn = await steer(thread_id, st.activeTurnId, instruction);
    return result("已发送补充指令。", { ok: true, mode: "steered", thread_id, turn_id: turn.turnId });
  }
  const resumed = await bridge.request<ThreadResponse>("thread/resume", { threadId: thread_id, approvalPolicy: "never" });
  store.ingestSubscribedThread(resumed.thread);
  store.getOrCreateThread(thread_id, {
    model: resumed.model, effort: resumed.reasoningEffort ?? st.effort, sandbox: sandboxNames[resumed.sandbox.type],
  });
  const { turn } = await bridge.request<TurnResponse>("turn/start", {
    threadId: thread_id, approvalPolicy: "never", input: input(instruction),
  });
  store.recordTurnStart(thread_id, turn.id);
  return result("已恢复线程并启动新回合。", { ok: true, mode: "resumed", thread_id, turn_id: turn.id });
});

server.registerTool("app_interrupt_thread", {
  description: "请求中断线程的当前回合。",
  inputSchema: { thread_id: threadId },
  _meta: appOnly,
}, async ({ thread_id }) => interrupt(thread_id));

server.registerTool("app_open_in_codex", {
  description: "在 Codex Desktop 中打开工作目录。",
  inputSchema: { thread_id: threadId.optional(), cwd: z.string().optional() },
  _meta: appOnly,
}, async ({ thread_id, cwd }) => {
  const st = thread_id === undefined ? undefined : store.getThread(thread_id);
  const opened = openInCodexDesktop(cwd ?? st?.cwd);
  if (!opened.ok) throw new Error(opened.message);
  return result(opened.message, opened);
});

server.registerTool("app_thread_action", {
  description: "归档、分叉、重命名线程或压缩上下文。",
  inputSchema: { thread_id: threadId, action: z.enum(["archive", "fork", "rename", "compact"]), name: z.string().optional() },
  _meta: appOnly,
}, async ({ thread_id, action, name }) => {
  const params = { threadId: thread_id };
  const data = { ok: true, action, thread_id };
  switch (action) {
    case "archive":
      await bridge.request("thread/archive", params);
      store.removeThread(thread_id);
      return result("线程已归档。", data);
    case "fork": {
      const fork = await bridge.request<ThreadResponse>("thread/fork", params);
      const parent = store.getThread(thread_id);
      store.ingestSubscribedThread(fork.thread);
      const st = store.getOrCreateThread(fork.thread.id, {
        role: parent?.role, sandbox: sandboxNames[fork.sandbox.type], model: fork.model,
        effort: fork.reasoningEffort ?? parent?.effort, turnCount: fork.thread.turns.length,
      });
      return result("线程已分叉。", { ...data, new_thread_id: st.id });
    }
    case "rename":
      if (!name?.trim()) throw new Error("重命名时必须提供非空的 name。");
      await bridge.request("thread/name/set", { ...params, name });
      store.getOrCreateThread(thread_id, { name, updatedAt: Math.floor(Date.now() / 1000) });
      return result("线程已重命名。", data);
    case "compact":
      await bridge.request("thread/compact/start", params);
      // Completion is reflected by the store's app-server notifications.
      return result("已请求压缩线程上下文。", data);
  }
});

bridge.on("stderr", (message: string) => console.error(message));

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  bridge.close();
  await server.close();
}

function fail(error: unknown): void {
  console.error(error);
  process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => { void shutdown().catch(fail); });
  }
  process.stdin.on("end", () => { void shutdown().catch(fail); });
  try {
    await server.connect(new StdioServerTransport());
  } catch (error) {
    fail(error);
    await shutdown();
  }
}
