import fs from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BridgeConnectionError, type CodexAppServerBridge, type JsonRpcNotification } from "./codex-bridge.js";
import { getGitStatusShort } from "./codex-locator.js";

export type TimelineKind =
  | "user"
  | "steer"
  | "command"
  | "file"
  | "message"
  | "reasoning"
  | "plan"
  | "search"
  | "tool"
  | "compaction"
  | "review"
  | "error";

export interface FileChangeEntry {
  path: string;
  kind: string;
  diff?: string;
}

export interface TimelineEvent {
  seq: number;
  id: string;
  turnId: string;
  kind: TimelineKind;
  status: "inProgress" | "completed" | "failed" | "declined";
  title?: string;
  text?: string;
  phase?: string;
  command?: string;
  cwd?: string;
  exitCode?: number | null;
  durationMs?: number | null;
  output?: string;
  changes?: FileChangeEntry[];
  startedAtMs: number;
  completedAtMs?: number | null;
}

export interface TokenUsageState {
  totalInput: number;
  totalCached: number;
  totalOutput: number;
  totalReasoning: number;
  lastInput: number;
  lastCached: number;
  cacheHitPct: number;
  modelContextWindow?: number | null;
}

export interface RateLimitWindow {
  usedPercent: number;
  remainingPercent: number;
  windowDurationMins: number;
  resetsAt: number | null;
}

export interface RateLimitsState {
  planType: string | null;
  primary: RateLimitWindow | null;
  secondary: RateLimitWindow | null;
  updatedAtMs: number;
}

export interface ThreadState {
  id: string;
  name: string;
  preview: string;
  cwd: string;
  projectName: string;
  role: string;
  model: string;
  effort: string;
  sandbox: string;
  ephemeral: boolean;
  status: "running" | "idle" | "interrupted" | "failed" | "notLoaded";
  activeTurnId: string | null;
  turnCount: number;
  compactions: number;
  createdAt: number;
  updatedAt: number;
  tokenUsage: TokenUsageState;
  events: TimelineEvent[];
  changedFiles: string[];
  turnDiffs: Map<string, TurnDiff>;
  lastError: string | null;
  hydratedUpdatedAt: number | null;
  subscribed: boolean;
  threadRevision: number;
  lastAccessedAtMs: number;
  finishedAtMs: number | null;
}

export interface ThreadSnapshot {
  id: string;
  name?: string | null;
  preview: string;
  cwd: string;
  model?: string | null;
  reasoningEffort?: string | null;
  ephemeral: boolean;
  path?: string | null;
  status: { type: "active" | "idle" | "systemError" | "notLoaded" };
  createdAt: number;
  updatedAt: number;
  turns: Array<{
    id: string;
    status: "inProgress" | "completed" | "failed" | "interrupted";
    items: Array<Record<string, unknown>>;
    error?: { message: string } | null;
    startedAt?: number | null;
    completedAt?: number | null;
  }>;
}

const MAX_EVENTS_PER_THREAD = 400;
export type WaitOutcome = "completed" | "timeout" | "removed" | "disconnected";

interface TurnDiff {
  full: string;
  files: Map<string, string>;
  fullFiles: Map<string, string>;
  changedFiles: string[];
}

const MAX_COMPLETED_TURNS = 128;
const MAX_DIFF_TURNS = 16;
const MAX_STREAM_BYTES = 128 * 1024;
const MAX_TURN_DIFF_BYTES = 128 * 1024;
const MAX_FILES_PER_TURN = 256;
const MAX_FILE_DIFF_BYTES = 32 * 1024;
const MAX_EVENT_DIFF_BYTES = 8 * 1024;
const TRUNCATED = "\n...[truncated]...\n";
const MAX_OUTPUT_CHARS = 12000;
const MAX_INACTIVE_THREADS = 80;
const EPHEMERAL_RETENTION_MS = 10 * 60 * 1000;
const STATE_DIR = path.join(os.homedir(), ".gemini", "state", "codex-collab");
const SESSIONS_LOG = path.join(STATE_DIR, "sessions.jsonl");
const deltaKinds = new Map<string, TimelineKind>([
  ["item/agentMessage/delta", "message"],
  ["item/commandExecution/outputDelta", "command"],
  ["item/plan/delta", "plan"],
  ["item/reasoning/summaryTextDelta", "reasoning"],
  ["item/reasoning/summaryPartAdded", "reasoning"],
]);

function updatedTime(seconds: number): number {
  return seconds * 1000;
}

function itemStatus(status: unknown, fallback: TimelineEvent["status"]): TimelineEvent["status"] {
  switch (status) {
    case "inProgress": case "completed": case "failed": case "declined":
      return status;
    default:
      return fallback;
  }
}

function emptyUsage(): TokenUsageState {
  return {
    totalInput: 0,
    totalCached: 0,
    totalOutput: 0,
    totalReasoning: 0,
    lastInput: 0,
    lastCached: 0,
    cacheHitPct: 0,
    modelContextWindow: null,
  };
}

function computeCacheHitPct(totalCached: number, totalInput: number, lastCached: number, lastInput: number): number {
  const num = totalInput > 0 ? totalCached : lastCached;
  const den = totalInput > 0 ? totalInput : lastInput;
  if (den <= 0 || num <= 0) return 0;
  if (num >= den) return 100;
  return Math.min(99, Math.round((num / den) * 100));
}

function parseTokenCountFromText(text: string): TokenUsageState | null {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes('"token_count"')) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = parsed.payload as Record<string, unknown> | undefined;
    if (!payload || payload.type !== "token_count") continue;
    const info = payload.info as Record<string, unknown> | null | undefined;
    if (!info || typeof info !== "object") continue;
    const total = (info.total_token_usage ?? {}) as Record<string, unknown>;
    const last = (info.last_token_usage ?? total) as Record<string, unknown>;
    const totalIn = Number(total.input_tokens ?? 0);
    const totalCached = Number(total.cached_input_tokens ?? 0);
    const lastIn = Number(last.input_tokens ?? 0);
    const lastCached = Number(last.cached_input_tokens ?? 0);
    if (lastIn <= 0 && totalIn <= 0) continue;
    const ctxWin = typeof info.model_context_window === "number" && info.model_context_window > 0
      ? info.model_context_window
      : null;
    return {
      totalInput: totalIn,
      totalCached,
      totalOutput: Number(total.output_tokens ?? 0),
      totalReasoning: Number(total.reasoning_output_tokens ?? 0),
      lastInput: lastIn,
      lastCached,
      cacheHitPct: computeCacheHitPct(totalCached, totalIn, lastCached, lastIn),
      modelContextWindow: ctxWin,
    };
  }
  return null;
}

const ROLLOUT_CHUNK_BYTES = 64 * 1024;
const MAX_ROLLOUT_LINE_BYTES = 1024 * 1024;

async function scanRollout(file: FileHandle, size: number): Promise<TokenUsageState | null> {
  const chunk = Buffer.allocUnsafe(ROLLOUT_CHUNK_BYTES);
  const parts: Buffer[] = [];
  let lineBytes = 0;
  for (let end = size; end > 0;) {
    const offset = Math.max(0, end - chunk.length);
    const { bytesRead } = await file.read(chunk, 0, end - offset, offset);
    end = offset;
    let right = bytesRead;
    for (let i = bytesRead - 1; i >= -1; i--) {
      if (i >= 0 && chunk[i] !== 10) continue;
      const piece = chunk.subarray(i + 1, right);
      lineBytes += piece.length;
      if (lineBytes <= MAX_ROLLOUT_LINE_BYTES && piece.length > 0) {
        parts.push(i === -1 && offset > 0 ? Buffer.from(piece) : piece);
      }
      if (i >= 0 || offset === 0) {
        if (lineBytes > 0 && lineBytes <= MAX_ROLLOUT_LINE_BYTES) {
          const usage = parseTokenCountFromText(Buffer.concat(parts.reverse(), lineBytes).toString("utf8"));
          if (usage) return usage;
        }
        parts.length = 0;
        lineBytes = 0;
      }
      right = i;
    }
  }
  return null;
}

function truncateBytes(text: string, limit: number, tail = false): string {
  if (Buffer.byteLength(text) <= limit) return text;
  const budget = limit - Buffer.byteLength(TRUNCATED);
  const bytes = Buffer.from(text);
  let edge = tail ? bytes.length - budget : budget;
  while ((bytes[edge] & 0xc0) === 0x80) edge += tail ? 1 : -1;
  return tail ? TRUNCATED + bytes.toString("utf8", edge) : bytes.toString("utf8", 0, edge) + TRUNCATED;
}

const itemEnvelope = z.object({ id: z.string().min(1), type: z.string() }).passthrough();
const part = z.object({ type: z.string(), text: z.string().optional() });
const itemFields: Record<string, z.ZodTypeAny> = {
  userMessage: z.object({ content: z.array(part) }),
  fileChange: z.object({ changes: z.array(z.object({
    path: z.string(), kind: z.union([z.string(), z.object({ type: z.string() })]), diff: z.string().optional(),
  })) }),
  reasoning: z.object({ summary: z.array(z.union([z.string(), z.object({ text: z.string() })])).optional() }),
  collabAgentToolCall: z.object({
    agentsStates: z.record(z.object({ status: z.string(), message: z.string().nullish() })).optional(),
    error: z.union([z.string(), z.object({ message: z.string().optional() })]).nullish(),
  }),
  mcpToolCall: z.object({
    result: z.object({ content: z.array(part).optional() }).nullish(),
    error: z.object({ message: z.string() }).nullish(),
  }),
  dynamicToolCall: z.object({ contentItems: z.array(part).nullish() }),
};
const threadStatus = z.object({ type: z.enum(["active", "idle", "systemError", "notLoaded"]) });
const turnEnvelope = z.object({ id: z.string().min(1) });
const completedTurn = turnEnvelope.extend({
  status: z.enum(["completed", "failed", "interrupted"]),
  error: z.object({ message: z.string() }).nullish(),
});
const startedThread = z.object({
  id: z.string().min(1), preview: z.string(), cwd: z.string(), ephemeral: z.boolean(),
  status: threadStatus, createdAt: z.number(), updatedAt: z.number(),
  name: z.string().nullish(), model: z.string().nullish(), reasoningEffort: z.string().nullish(),
  path: z.string().nullish(),
  turns: z.array(turnEnvelope.extend({
    status: z.enum(["inProgress", "completed", "failed", "interrupted"]),
    items: z.array(itemEnvelope), error: z.object({ message: z.string() }).nullish(),
    startedAt: z.number().nullish(), completedAt: z.number().nullish(),
  })),
});

function projectNameFromCwd(cwd: string): string {
  if (!cwd) return "(unknown)";
  const cleaned = cwd.replace(/[\\/]+$/, "");
  const base = path.basename(cleaned);
  return base || cleaned;
}

function truncateTail(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `...(truncated ${text.length - maxChars} chars)...\n` + text.slice(-maxChars);
}

export class ThreadRemovedError extends Error {
  constructor(public readonly threadId: string) {
    super(`线程 ${threadId} 已被归档或移除。`);
    this.name = "ThreadRemovedError";
  }
}

function decodeGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.replace(/^[ab]\//, "");
  }
  const inner = trimmed.slice(1, -1);
  const chunks: Buffer[] = [];
  const simpleEscapes: Record<string, number> = {
    a: 0x07, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b, "\\": 0x5c, '"': 0x22,
  };
  let plainStart = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] !== "\\" || i + 1 >= inner.length) continue;
    const octal = inner.slice(i + 1, i + 4);
    const next = inner[i + 1];
    if (/^[0-7]{3}$/.test(octal)) {
      if (i > plainStart) chunks.push(Buffer.from(inner.slice(plainStart, i), "utf8"));
      chunks.push(Buffer.from([parseInt(octal, 8)]));
      i += 3;
      plainStart = i + 1;
      continue;
    }
    if (next in simpleEscapes) {
      if (i > plainStart) chunks.push(Buffer.from(inner.slice(plainStart, i), "utf8"));
      chunks.push(Buffer.from([simpleEscapes[next]]));
      i += 1;
      plainStart = i + 1;
    }
  }
  if (plainStart < inner.length) {
    chunks.push(Buffer.from(inner.slice(plainStart), "utf8"));
  }
  return Buffer.concat(chunks).toString("utf8").replace(/^[ab]\//, "");
}

function parseDiffGitHeaderBPath(headerLine: string): string | null {
  if (!headerLine.startsWith("diff --git ")) return null;
  const rest = headerLine.replace(/\r$/, "").slice("diff --git ".length);
  if (rest.startsWith('"')) {
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === "\\") {
        i += 2;
        continue;
      }
      if (rest[i] === '"') {
        if (rest[i + 1] !== " ") return null;
        return decodeGitPath(rest.slice(i + 2));
      }
      i++;
    }
    return null;
  }
  // Exact same-path check handles unquoted paths containing " b/", e.g. "a/dir b/file.txt b/dir b/file.txt"
  if (rest.startsWith("a/") && rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (rest[mid] === " " && rest.slice(mid + 1).startsWith("b/")) {
      const aPath = rest.slice(2, mid);
      const bPath = rest.slice(mid + 3);
      if (aPath === bPath) return bPath;
    }
  }
  const quotedSep = rest.indexOf(' "b/');
  if (quotedSep >= 0) return decodeGitPath(rest.slice(quotedSep + 1));
  const bareSep = rest.lastIndexOf(" b/");
  if (bareSep >= 0) return decodeGitPath(rest.slice(bareSep + 1));
  return null;
}

function parseChunkFilePath(chunk: string): string | null {
  const lines = chunk.split(/\r?\n/);
  let minusPath: string | null = null;
  let renameFrom: string | null = null;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("@@ ")) break;
    if (line.startsWith("rename to ")) {
      const target = decodeGitPath(line.slice("rename to ".length));
      if (target) return target;
    }
    if (line.startsWith("rename from ")) {
      renameFrom = decodeGitPath(line.slice("rename from ".length));
    }
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4).trim();
      if (raw !== "/dev/null") {
        // Strip optional trailing tab metadata only on unquoted +++ paths
        const cleaned = raw.startsWith('"') ? raw : raw.split("\t")[0];
        const target = decodeGitPath(cleaned);
        if (target) return target;
      }
    }
    if (line.startsWith("--- ")) {
      const raw = line.slice(4).trim();
      if (raw !== "/dev/null") {
        const cleaned = raw.startsWith('"') ? raw : raw.split("\t")[0];
        minusPath = decodeGitPath(cleaned);
      }
    }
  }
  return parseDiffGitHeaderBPath(lines[0] ?? "") ?? minusPath ?? renameFrom;
}

function parseUnifiedDiffByFile(fullDiff: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  const chunks = fullDiff.split(/(?=^diff --git )/m);
  for (const chunk of chunks) {
    if (!chunk.startsWith("diff --git ")) continue;
    const filePath = parseChunkFilePath(chunk);
    if (filePath) result[filePath] = chunk;
  }
  return result;
}

export class CodexStateStore {
  private readonly serverEpoch = randomUUID();
  private nextThreadRevision = 1;
  private threads = new Map<string, ThreadState>();
  private rateLimits: RateLimitsState | null = null;
  private seqCounter = 1;
  private turnWaiters = new Map<string, Map<(outcome?: WaitOutcome) => void, string | null | undefined>>();
  private disconnectRevision = 0;
  private rolloutPaths = new WeakMap<ThreadState, string>();
  private rolloutCache = new WeakMap<ThreadState, {
    path: string; size: number; mtimeMs: number; usage: Promise<TokenUsageState | null>;
  }>();
  private lastTurnIds = new WeakMap<ThreadState, string>();
  private completedTurns = new WeakMap<ThreadState, Set<string>>();
  private finalizedTurns = new WeakMap<ThreadState, Set<string>>();
  private liveTurnVersions = new WeakMap<ThreadState, number>();
  private liveEvents = new WeakSet<TimelineEvent>();
  private textStats = new WeakMap<ThreadState, Map<string, { totalChars: number; truncated: boolean }>>();
  private hydrations = new Map<string, Promise<ThreadState>>();
  private activeHydrationTokens = new Map<string, Set<symbol>>();
  private activeListRemovals = new Set<Set<string>>();
  private pendingSteers = new Map<string, TimelineEvent[]>();

  constructor(private readonly bridge: CodexAppServerBridge) {
    this.bridge.on("notification", (notif: JsonRpcNotification) => {
      this.handleNotification(notif);
    });
    this.bridge.on("disconnected", (message: string) => {
      this.disconnectRevision++;
      for (const st of this.threads.values()) {
        if (!st.subscribed) continue;
        st.subscribed = false;
        st.hydratedUpdatedAt = null;
        this.notifyWaiters(st.id, "disconnected");
        if (st.status !== "running") continue;
        st.activeTurnId = null;
        st.status = "failed";
        st.lastError = message;
        st.finishedAtMs = Date.now();
        this.recordLiveTurnUpdate(st);
        this.pendingSteers.delete(st.id);
      }
    });
    setInterval(() => this.pruneThreads(), 60_000).unref();
  }

  public getRateLimits(): RateLimitsState | null {
    return this.rateLimits;
  }

  public async refreshRateLimits(): Promise<RateLimitsState | null> {
    const res = await this.bridge.request<Record<string, unknown>>("account/rateLimits/read", undefined, 12000);
    this.ingestRateLimits(res);
    return this.rateLimits;
  }

  private ingestRateLimits(payload: Record<string, unknown>): void {
    const rl = (payload.rateLimits ?? payload) as Record<string, unknown>;
    if (!rl || typeof rl !== "object") return;
    const parseWin = (w: unknown): RateLimitWindow | null => {
      if (!w || typeof w !== "object") return null;
      const obj = w as Record<string, unknown>;
      const used = Number(obj.usedPercent ?? 0);
      return {
        usedPercent: used,
        remainingPercent: Math.max(0, Math.min(100, Math.round(100 - used))),
        windowDurationMins: Number(obj.windowDurationMins ?? 0),
        resetsAt: typeof obj.resetsAt === "number" ? obj.resetsAt : null,
      };
    };
    this.rateLimits = {
      planType: typeof rl.planType === "string" ? rl.planType : null,
      primary: parseWin(rl.primary),
      secondary: parseWin(rl.secondary),
      updatedAtMs: Date.now(),
    };
  }

  public getOrCreateThread(id: string, seed?: Partial<ThreadState>): ThreadState {
    let st = this.threads.get(id);
    if (!st) {
      const cwd = seed?.cwd ?? "";
      const nowSec = Math.floor(Date.now() / 1000);
      st = {
        id,
        name: seed?.name || "",
        preview: seed?.preview || "",
        cwd,
        projectName: projectNameFromCwd(cwd),
        role: seed?.role || "exec",
        model: seed?.model || "gpt-6.2-sol",
        effort: seed?.effort || "medium",
        sandbox: seed?.sandbox || "workspace-write",
        ephemeral: Boolean(seed?.ephemeral),
        status: seed?.status || "idle",
        activeTurnId: seed?.activeTurnId ?? null,
        turnCount: seed?.turnCount ?? 0,
        compactions: seed?.compactions ?? 0,
        createdAt: seed?.createdAt ?? nowSec,
        updatedAt: seed?.updatedAt ?? 0,
        tokenUsage: seed?.tokenUsage ?? emptyUsage(),
        events: seed?.events ?? [],
        changedFiles: seed?.changedFiles ?? [],
        turnDiffs: new Map(),
        lastError: null,
        hydratedUpdatedAt: null,
        subscribed: false,
        threadRevision: this.nextThreadRevision++,
        lastAccessedAtMs: updatedTime(seed?.updatedAt ?? nowSec),
        finishedAtMs: null,
      };
      this.threads.set(id, st);
    } else if (seed) {
      if (seed.name !== undefined) st.name = seed.name;
      if (seed.preview && !st.preview) st.preview = seed.preview;
      if (seed.cwd && seed.cwd !== st.cwd) {
        st.cwd = seed.cwd;
        st.projectName = projectNameFromCwd(seed.cwd);
      }
      if (seed.role) st.role = seed.role;
      if (seed.model) st.model = seed.model;
      if (seed.effort) st.effort = seed.effort;
      if (seed.sandbox) st.sandbox = seed.sandbox;
      if (seed.ephemeral !== undefined) st.ephemeral = seed.ephemeral;
      if (seed.createdAt !== undefined) st.createdAt = seed.createdAt;
      if (seed.turnCount !== undefined) st.turnCount = Math.max(st.turnCount, seed.turnCount);
      if (seed.updatedAt !== undefined) st.updatedAt = Math.max(st.updatedAt, seed.updatedAt);
    }
    return st;
  }

  public getThread(id: string): ThreadState | undefined {
    const st = this.threads.get(id);
    if (st) st.lastAccessedAtMs = Date.now();
    return st;
  }

  public pruneThreads(now = Date.now()): void {
    const inactiveHistory: ThreadState[] = [];
    for (const st of this.threads.values()) {
      if (st.status === "running" || this.turnWaiters.has(st.id) || this.hydrations.has(st.id)) continue;
      if (!st.ephemeral) inactiveHistory.push(st);
      else if (now - (st.finishedAtMs ?? updatedTime(st.updatedAt)) >= EPHEMERAL_RETENTION_MS) this.removeThread(st.id);
    }
    inactiveHistory.sort((a, b) => Math.max(b.lastAccessedAtMs, updatedTime(b.updatedAt)) -
      Math.max(a.lastAccessedAtMs, updatedTime(a.updatedAt)));
    for (const st of inactiveHistory.slice(MAX_INACTIVE_THREADS)) this.removeThread(st.id);
  }

  public generation(st: ThreadState): string {
    return `${this.serverEpoch}:${st.threadRevision}`;
  }

  public removeThread(threadId: string): void {
    for (const removed of this.activeListRemovals) removed.add(threadId);
    this.activeHydrationTokens.delete(threadId);
    this.threads.delete(threadId);
    this.hydrations.delete(threadId);
    this.pendingSteers.delete(threadId);
    this.notifyWaiters(threadId, "removed");
  }

  public recordTurnStart(threadId: string, turnId: string): void {
    const st = this.getOrCreateThread(threadId);
    if (this.lastTurnIds.get(st) === turnId) return;
    this.lastTurnIds.set(st, turnId);
    st.activeTurnId = turnId;
    st.status = "running";
    st.turnCount += 1;
    st.lastError = null;
    st.lastAccessedAtMs = Date.now();
    st.finishedAtMs = null;
    this.recordLiveTurnUpdate(st);
  }

  private recordLiveTurnUpdate(st: ThreadState): void {
    this.liveTurnVersions.set(st, (this.liveTurnVersions.get(st) ?? 0) + 1);
  }

  public markSteerSent(threadId: string, instruction: string): TimelineEvent {
    const st = this.getOrCreateThread(threadId);
    const event = this.pushEvent(st, {
      id: `steer_${Date.now()}_${this.seqCounter}`,
      turnId: st.activeTurnId ?? "",
      kind: "steer",
      status: "completed",
      title: "实时纠偏 / Steer",
      text: instruction,
      startedAtMs: Date.now(),
      completedAtMs: Date.now(),
    });
    const queue = this.pendingSteers.get(threadId) ?? [];
    queue.push(event);
    this.pendingSteers.set(threadId, queue);
    return event;
  }

  public markSteerFailed(threadId: string, event: TimelineEvent): void {
    const queue = this.pendingSteers.get(threadId);
    const index = queue?.indexOf(event) ?? -1;
    if (index >= 0) queue?.splice(index, 1);
    const st = this.threads.get(threadId);
    if (st) this.pushEvent(st, { ...event, status: "failed" });
  }

  public ingestThreadSnapshot(snapshot: ThreadSnapshot): ThreadState {
    const { id, name, cwd, preview, model, reasoningEffort, ephemeral, status, createdAt, updatedAt } = snapshot;
    const statuses = { active: "running", idle: "idle", systemError: "failed", notLoaded: "notLoaded" } as const;
    const cached = this.threads.get(id);
    const newerTerminalSnapshot = cached && !cached.subscribed &&
      (cached.activeTurnId !== null || cached.status === "running") &&
      updatedAt >= cached.updatedAt && status.type !== "active";
    const st = this.getOrCreateThread(id, {
      name: name ?? undefined, cwd, preview, model: model ?? undefined, effort: reasoningEffort ?? undefined,
      ephemeral, createdAt, updatedAt,
    });
    if (newerTerminalSnapshot) {
      st.activeTurnId = null;
      st.status = statuses[status.type];
      st.hydratedUpdatedAt = null;
      this.notifyWaiters(id);
    } else if (!st.activeTurnId && updatedAt >= st.updatedAt && !(st.finishedAtMs && st.subscribed)) {
      st.status = statuses[status.type];
    }
    return st;
  }

  public ingestSubscribedThread(snapshot: ThreadSnapshot): ThreadState {
    const st = this.ingestThreadSnapshot(snapshot);
    st.subscribed = true;
    if (snapshot.turns.length || st.hydratedUpdatedAt === null) this.replayHistory(st, snapshot, true);
    return st;
  }

  public async syncThreadList(limit = 40, cwdFilter?: string): Promise<ThreadState[]> {
    const removedDuringList = new Set<string>();
    this.activeListRemovals.add(removedDuringList);
    try {
      const { data } = await this.bridge.request<{ data: ThreadSnapshot[] }>(
        "thread/list", { limit, archived: false, cwd: cwdFilter }, 15000
      );
      const listed = new Set(
        data
          .filter((raw) => !removedDuringList.has(raw.id))
          .map((raw) => this.ingestThreadSnapshot(raw))
      );
      for (const st of this.threads.values()) {
        if (st.activeTurnId && !removedDuringList.has(st.id) && (!cwdFilter || st.cwd === cwdFilter)) {
          listed.add(st);
        }
      }
      const all = [...listed];
      all.sort((a, b) => {
        if (a.status === "running" && b.status !== "running") return -1;
        if (b.status === "running" && a.status !== "running") return 1;
        return b.updatedAt - a.updatedAt;
      });
      this.pruneThreads();
      return all.slice(0, limit);
    } finally {
      this.activeListRemovals.delete(removedDuringList);
    }
  }

  public async ensureHydrated(threadId: string, force = false): Promise<ThreadState> {
    const existing = this.getThread(threadId);
    const reuse = !force && existing && (existing.ephemeral || (existing.subscribed &&
      existing.hydratedUpdatedAt !== null && existing.updatedAt <= existing.hydratedUpdatedAt));
    const pending = this.hydrations.get(threadId);
    if (pending) return pending;
    const hydration = (reuse ? this.hydrateTokenUsage(existing).then(() => existing) :
      this.readHistory(threadId, existing)).finally(() => {
      if (this.hydrations.get(threadId) === hydration) this.hydrations.delete(threadId);
    });
    this.hydrations.set(threadId, hydration);
    return hydration;
  }

  private async readHistory(threadId: string, existing?: ThreadState): Promise<ThreadState> {
    const liveTurnVersion = existing ? this.liveTurnVersions.get(existing) ?? 0 : 0;
    const token = Symbol("hydration");
    const tokens = this.activeHydrationTokens.get(threadId) ?? new Set<symbol>();
    tokens.add(token);
    this.activeHydrationTokens.set(threadId, tokens);
    try {
      let thread: ThreadSnapshot;
      try {
        ({ thread } = await this.bridge.request<{ thread: ThreadSnapshot }>(
          "thread/read", { threadId, includeTurns: true }, 15000
        ));
      } catch (err) {
        if (!this.activeHydrationTokens.get(threadId)?.has(token)) {
          throw new ThreadRemovedError(threadId);
        }
        throw err;
      }
      if (!this.activeHydrationTokens.get(threadId)?.has(token)) {
        throw new ThreadRemovedError(threadId);
      }
      if (existing && this.threads.get(threadId) !== existing) {
        throw new ThreadRemovedError(threadId);
      }
      const st = this.ingestThreadSnapshot(thread);
      const applyTurnState = (this.liveTurnVersions.get(st) ?? 0) === liveTurnVersion;
      this.replayHistory(st, thread, applyTurnState);
      st.lastAccessedAtMs = Date.now();
      await this.hydrateTokenUsage(st);
      if (!this.activeHydrationTokens.get(threadId)?.has(token)) {
        throw new ThreadRemovedError(threadId);
      }
      return st;
    } finally {
      const current = this.activeHydrationTokens.get(threadId);
      if (current) {
        current.delete(token);
        if (current.size === 0) this.activeHydrationTokens.delete(threadId);
      }
    }
  }

  private async hydrateTokenUsage(st: ThreadState): Promise<void> {
    const rolloutPath = this.rolloutPaths.get(st);
    if (!rolloutPath || (st.subscribed && st.tokenUsage.lastInput !== 0)) return;
    const previousUsage = st.tokenUsage;
    try {
      const metadata = await stat(rolloutPath);
      if (!metadata.isFile() || metadata.size === 0) return;
      let cached = this.rolloutCache.get(st);
      if (cached?.path !== rolloutPath || cached.size !== metadata.size || cached.mtimeMs !== metadata.mtimeMs) {
        const usage = open(rolloutPath, "r").then(async (file) => {
          try {
            return await scanRollout(file, metadata.size);
          } finally {
            await file.close();
          }
        });
        cached = { path: rolloutPath, size: metadata.size, mtimeMs: metadata.mtimeMs, usage };
        this.rolloutCache.set(st, cached);
      }
      const usage = await cached.usage;
      if (usage && st.tokenUsage === previousUsage && this.rolloutPaths.get(st) === rolloutPath) st.tokenUsage = usage;
    } catch (error) {
      this.rolloutCache.delete(st);
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EACCES" && code !== "EPERM") throw error;
    }
  }

  private replayHistory(st: ThreadState, thread: ThreadSnapshot, applyTurnState: boolean): void {
    const previous = new Map(st.events.map((event) => [event.id, event]));
    const merged = new Map<string, TimelineEvent>();
    let compactions = 0;
    for (const turn of thread.turns) {
      for (const item of turn.items) {
        const prior = previous.get(String(item.id));
        const event = this.decodeItem(st, turn.id, item, turn.status === "interrupted" ? "failed" : turn.status, prior,
          updatedTime(turn.startedAt ?? thread.createdAt),
          turn.completedAt == null ? undefined : updatedTime(turn.completedAt));
        if (!event) continue;
        const preferLive = prior && this.liveEvents.has(prior) &&
          (st.subscribed || prior.status !== "inProgress" || event.status === "inProgress" || !applyTurnState);
        if (!preferLive) this.recordFileChanges(st, event);
        const imported = preferLive ? prior : { ...this.boundEvent(st, event), seq: prior?.seq ?? this.seqCounter++ };
        merged.set(event.id, imported);
        if (imported.kind === "compaction" && imported.status === "completed") compactions++;
      }
    }
    for (const event of st.events) {
      if (!merged.has(event.id) && this.liveEvents.has(event)) merged.set(event.id, event);
    }
    const events = [...merged.values()].slice(-MAX_EVENTS_PER_THREAD);
    if (st.hydratedUpdatedAt !== thread.updatedAt || !isDeepStrictEqual(st.events, events)) {
      st.events = events;
      st.threadRevision = this.nextThreadRevision++;
    }
    const statsMap = this.textStats.get(st);
    if (statsMap) {
      const retained = new Set(st.events.map((event) => event.id));
      for (const key of statsMap.keys()) {
        if (!retained.has(key)) statsMap.delete(key);
      }
    }
    st.hydratedUpdatedAt = thread.updatedAt;
    st.turnCount = Math.max(st.turnCount, thread.turns.length);
    st.compactions = Math.max(st.compactions, compactions);
    if (thread.path) this.rolloutPaths.set(st, thread.path);
    const doneTurns = this.completedTurns.get(st) ?? new Set<string>();
    this.completedTurns.set(st, doneTurns);
    let sawCompletedTurn = false;
    for (const turn of thread.turns) {
      if (turn.status !== "inProgress") {
        doneTurns.delete(turn.id);
        doneTurns.add(turn.id);
        sawCompletedTurn = true;
      }
    }
    this.trimCompletedTurns(st, doneTurns);
    const latest = thread.turns.at(-1);
    const liveTurnMissing = st.subscribed && st.activeTurnId && this.liveTurnVersions.has(st) &&
      !thread.turns.some((turn) => turn.id === st.activeTurnId);
    if (applyTurnState && latest && thread.updatedAt >= st.updatedAt && !liveTurnMissing) {
      this.lastTurnIds.set(st, latest.id);
      const active = latest.status === "inProgress" && (st.subscribed || thread.status.type === "active");
      st.activeTurnId = active ? latest.id : null;
      if (active) st.status = "running";
      else if (latest.status !== "inProgress") st.status = latest.status === "completed" ? "idle" : latest.status;
      else if (thread.status.type !== "active") {
        st.status = thread.status.type === "systemError" ? "failed" : thread.status.type;
      }
      st.lastError = latest.error?.message ?? null;
      if (!active || sawCompletedTurn) this.notifyWaiters(st.id);
    } else if (sawCompletedTurn) {
      this.notifyWaiters(st.id);
    }
  }

  private trimCompletedTurns(st: ThreadState, turns: Set<string>): void {
    if (turns.size <= MAX_COMPLETED_TURNS) return;
    const targets = new Set(this.turnWaiters.get(st.id)?.values());
    for (const id of [...turns].slice(0, -MAX_COMPLETED_TURNS)) {
      if (!targets.has(id)) turns.delete(id);
    }
  }

  public waitForTurn(
    threadId: string,
    waitSeconds: number,
    targetTurnId?: string | null
  ): Promise<WaitOutcome> {
    const st = this.threads.get(threadId);
    if (!st) return Promise.resolve("removed");
    const isTargetDone = () => st.status !== "running" ||
      (targetTurnId != null && Boolean(this.completedTurns.get(st)?.has(targetTurnId)));
    if (isTargetDone()) return Promise.resolve("completed");
    const ms = Math.max(1000, Math.min(300000, waitSeconds * 1000));
    return new Promise((resolve, reject) => {
      const waiters = this.turnWaiters.get(threadId) ?? new Map();
      this.turnWaiters.set(threadId, waiters);
      let settled = false;
      let poll: NodeJS.Timeout | undefined;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        clearTimeout(poll);
        waiters.delete(onDone);
        if (waiters.size === 0) this.turnWaiters.delete(threadId);
        const turns = this.completedTurns.get(st);
        if (turns) this.trimCompletedTurns(st, turns);
      };
      const onDone = (outcome?: WaitOutcome) => {
        if (settled || (!outcome && !isTargetDone())) return;
        cleanup();
        resolve(outcome ?? "completed");
      };
      const timer = setTimeout(() => onDone("timeout"), ms);
      timer.unref();
      waiters.set(onDone, targetTurnId);
      const pollHistory = () => {
        poll = setTimeout(async () => {
          const revision = this.disconnectRevision;
          try {
            if (!st.subscribed) await this.ensureHydrated(threadId, true);
            onDone();
          } catch (error) {
            if (settled) return;
            if (error instanceof ThreadRemovedError) {
              onDone("removed");
              return;
            }
            if (revision === this.disconnectRevision && !(error instanceof BridgeConnectionError)) {
              cleanup();
              reject(error);
            }
          }
          if (!settled) pollHistory();
        }, 1000);
        poll.unref();
      };
      pollHistory();
    });
  }

  private notifyWaiters(threadId: string, outcome?: WaitOutcome): void {
    for (const complete of this.turnWaiters.get(threadId)?.keys() ?? []) complete(outcome);
  }

  private getTextStatsMap(st: ThreadState): Map<string, { totalChars: number; truncated: boolean }> {
    let map = this.textStats.get(st);
    if (!map) {
      map = new Map();
      this.textStats.set(st, map);
    }
    return map;
  }

  private boundEvent<T extends Omit<TimelineEvent, "seq">>(
    st: ThreadState,
    event: T,
    rawTotalChars?: number,
    alreadyTruncated = false
  ): T {
    if (event.text !== undefined &&
      (event.kind === "message" || event.kind === "plan" || event.kind === "reasoning" || event.kind === "review")) {
      const statsMap = this.getTextStatsMap(st);
      const totalChars = rawTotalChars ?? event.text.length;
      const raw = alreadyTruncated && event.text.startsWith(TRUNCATED)
        ? event.text.slice(TRUNCATED.length)
        : event.text;
      const exceeded = Buffer.byteLength(event.text, "utf8") > MAX_STREAM_BYTES ||
        (alreadyTruncated && Buffer.byteLength(TRUNCATED + raw, "utf8") > MAX_STREAM_BYTES);
      if (exceeded) {
        event.text = truncateBytes(raw, MAX_STREAM_BYTES, true);
      } else if (alreadyTruncated) {
        event.text = TRUNCATED + raw;
      }
      statsMap.set(event.id, { totalChars, truncated: exceeded || alreadyTruncated });
    }
    if (event.changes) {
      let remaining = MAX_EVENT_DIFF_BYTES;
      event.changes = event.changes.map((change) => {
        if (!change.diff) return change;
        const diff = remaining >= Buffer.byteLength(TRUNCATED) ? truncateBytes(change.diff, remaining) : undefined;
        remaining -= diff ? Buffer.byteLength(diff) : 0;
        return { ...change, diff };
      });
    }
    return event;
  }

  private pushEvent(
    st: ThreadState,
    ev: Omit<TimelineEvent, "seq">,
    rawTotalChars?: number,
    alreadyTruncated = false
  ): TimelineEvent {
    const index = st.events.findIndex((event) => event.id === ev.id);
    const prior = st.events[index];
    const full = this.boundEvent(
      st,
      { ...prior, ...ev, seq: this.seqCounter++, startedAtMs: prior?.startedAtMs ?? ev.startedAtMs },
      rawTotalChars,
      alreadyTruncated
    );
    this.liveEvents.add(full);
    if (index >= 0) st.events[index] = full;
    else {
      st.events.push(full);
      if (st.events.length > MAX_EVENTS_PER_THREAD) {
        const evicted = st.events.shift();
        if (evicted) this.textStats.get(st)?.delete(evicted.id);
      }
    }
    st.lastAccessedAtMs = Date.now();
    return full;
  }

  private cacheTurnDiff(st: ThreadState, turnId: string): TurnDiff {
    let entry = st.turnDiffs.get(turnId);
    if (!entry) {
      entry = { full: "", files: new Map(), fullFiles: new Map(), changedFiles: [] };
      st.turnDiffs.set(turnId, entry);
      if (st.turnDiffs.size > MAX_DIFF_TURNS) {
        const latest = this.getTargetTurnId(st);
        const evicted = [...st.turnDiffs.keys()].find((id) => id !== latest)!;
        st.turnDiffs.delete(evicted);
      }
    }
    return entry;
  }

  private cacheFileDiff(files: Map<string, string>, file: string, diff: string): void {
    files.delete(file);
    files.set(file, truncateBytes(diff, MAX_FILE_DIFF_BYTES));
    let bytes = [...files.values()].reduce((sum, value) => sum + Buffer.byteLength(value), 0);
    for (const [key, value] of files) {
      if (bytes <= MAX_TURN_DIFF_BYTES && files.size <= MAX_FILES_PER_TURN) break;
      files.delete(key);
      bytes -= Buffer.byteLength(value);
    }
  }

  private recordFileChanges(st: ThreadState, event: Omit<TimelineEvent, "seq">): void {
    if (event.kind !== "file" || event.status !== "completed") return;
    for (const { path: file, diff } of event.changes!) {
      if (!file) continue;
      if (!st.changedFiles.includes(file)) st.changedFiles.push(file);
      if (diff) this.cacheFileDiff(this.cacheTurnDiff(st, event.turnId).files, file, diff);
    }
  }

  public getTurnDiff(st: ThreadState, filePath?: string, turnId?: string): {
    diff: string; turnId: string | null; changedFiles: string[];
  } {
    const selected = turnId ?? this.getTargetTurnId(st) ?? [...st.turnDiffs.keys()].at(-1) ?? null;
    const entry = selected === null ? undefined : st.turnDiffs.get(selected);
    const changedFiles = [...new Set([
      ...st.changedFiles, ...[...st.turnDiffs.values()].flatMap((cached) => cached.changedFiles),
    ])];
    if (filePath === undefined) {
      const diff = entry?.full || (turnId === undefined ? "" : [...(entry?.files.values() ?? [])].join("\n"));
      return { diff: truncateBytes(diff, MAX_TURN_DIFF_BYTES), turnId: selected, changedFiles };
    }
    const diff = entry?.fullFiles.get(filePath) ?? entry?.files.get(filePath);
    if (diff || turnId !== undefined) return { diff: diff ?? "", turnId: selected, changedFiles };
    for (const [id, older] of [...st.turnDiffs].reverse()) {
      const cached = older.fullFiles.get(filePath) ?? older.files.get(filePath);
      if (cached) return { diff: cached, turnId: id, changedFiles };
    }
    return { diff: "", turnId: null, changedFiles };
  }

  private decodeItem(
    st: ThreadState,
    turnId: string,
    item: Record<string, unknown>,
    phaseStatus: TimelineEvent["status"],
    prior: TimelineEvent | undefined,
    startedAtMs = Date.now(),
    completedAtMs?: number,
  ): Omit<TimelineEvent, "seq"> | undefined {
    const status = itemStatus(item.status, phaseStatus);
    const timing = {
      id: String(item.id),
      turnId,
      status,
      startedAtMs: prior?.startedAtMs ?? startedAtMs,
      completedAtMs: status === "inProgress" ? null : completedAtMs ?? prior?.completedAtMs ?? null,
    };
    switch (item.type) {
      case "userMessage": {
        const content = item.content as Array<{ type: string; text?: string }>;
        const text = content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
        if (!text) return;
        return { ...timing, kind: "user", status: "completed", text,
          completedAtMs: timing.completedAtMs ?? timing.startedAtMs };
      }
      case "agentMessage":
        return { ...timing, kind: "message", phase: item.phase as string | undefined,
          text: typeof item.text === "string" && (item.text || status !== "inProgress") ? item.text : prior?.text ?? "" };
      case "commandExecution": {
        const durationMs = typeof item.durationMs === "number" ? item.durationMs :
          completedAtMs === undefined ? prior?.durationMs : Math.max(0, completedAtMs - timing.startedAtMs);
        const output = typeof item.aggregatedOutput === "string" ? { output: truncateTail(item.aggregatedOutput) } :
          prior?.output === undefined ? {} : { output: prior.output };
        return { ...timing, kind: "command", command: String(item.command ?? prior?.command ?? ""),
          cwd: typeof item.cwd === "string" ? item.cwd : prior?.cwd ?? st.cwd,
          exitCode: typeof item.exitCode === "number" ? item.exitCode : prior?.exitCode ?? null,
          durationMs, ...output };
      }
      case "fileChange": {
        const rawChanges = item.changes as Array<{ path: string; kind: string | { type: string }; diff?: string }>;
        const changes = rawChanges.map(({ path, kind, diff }) => ({ path, kind: typeof kind === "string" ? kind : kind.type, diff }));
        return { ...timing, kind: "file", changes };
      }
      case "reasoning": {
        const summary = item.summary as Array<string | { text: string }> | undefined;
        const summaryText = summary?.map((part) => typeof part === "string" ? part : part.text).join("\n\n") ?? "";
        const text = summaryText.trim() ? summaryText : prior?.text;
        if (!text?.trim()) return;
        return { ...timing, kind: "reasoning", text };
      }
      case "plan":
        return { ...timing, kind: "plan",
          text: typeof item.text === "string" && (item.text || status !== "inProgress") ? item.text : prior?.text ?? "" };
      case "collabAgentToolCall": {
        const states = item.agentsStates as Record<string, { status: string; message: string | null }> | undefined;
        const details = Object.values(states ?? {}).map(({ status: agentStatus, message }) => message || agentStatus);
        const error = item.error as { message?: string } | string | undefined;
        const text = (typeof error === "string" ? error : error?.message) || details.join("\n");
        return { ...timing, kind: "tool", title: String(item.tool),
          status: item.status === "interrupted" ? "failed" : status, text: text.slice(0, 1000) || undefined };
      }
      case "mcpToolCall":
      case "dynamicToolCall": {
        const prefix = item.type === "mcpToolCall" ? item.server : item.namespace;
        const error = item.error as { message: string } | null | undefined;
        const result = item.result as { content?: unknown[]; structuredContent?: unknown } | null | undefined;
        const content = (result?.content ?? item.contentItems) as Array<{ type: string; text?: string }> | undefined;
        const resultText = content?.filter((part) => part.type === "text" || part.type === "inputText")
          .map((part) => part.text).filter(Boolean).join("\n");
        const text = error?.message || resultText ||
          (result?.structuredContent != null ? JSON.stringify(result.structuredContent) : undefined) ||
          (content?.length ? `${content.length} result item(s)` : undefined);
        return { ...timing, kind: "tool", title: prefix ? `${prefix}/${item.tool}` : String(item.tool),
          durationMs: typeof item.durationMs === "number" ? item.durationMs : undefined,
          text: text?.slice(0, 1000) };
      }
      case "webSearch": {
        const text = String(item.query ?? "");
        return { ...timing, kind: "search", title: text || "Web Search", text };
      }
      case "contextCompaction":
        return { ...timing, kind: "compaction", title: "上下文压缩" };
      case "enteredReviewMode":
      case "exitedReviewMode":
        if (typeof item.review === "string" && item.review) return { ...timing, kind: "review", text: item.review };
    }
  }

  private ingestThreadItem(
    st: ThreadState,
    turnId: string,
    item: Record<string, unknown>,
    phaseStatus: "inProgress" | "completed",
    startedAtMs?: number,
    completedAtMs?: number,
  ): void {
    const id = String(item.id);
    const prior = st.events.find((event) => event.id === id);
    const event = this.decodeItem(st, turnId, item, phaseStatus, prior, startedAtMs, completedAtMs);
    if (!event) {
      if (prior?.kind === "reasoning" && !prior.text?.trim()) st.events = st.events.filter((ev) => ev.id !== id);
      return;
    }
    if (event.kind === "user") {
      const pending = this.pendingSteers.get(st.id);
      if (pending?.length && pending[0].text?.trim() === event.text) {
        pending.shift();
        return;
      }
      if (!st.preview) st.preview = event.text!.slice(0, 140);
    }
    if (event.kind === "compaction" && event.status === "completed" && prior?.status !== "completed") st.compactions++;
    const priorStat = prior ? this.textStats.get(st)?.get(id) : undefined;
    const reusedPriorText = Boolean(
      prior &&
      priorStat &&
      event.text === prior.text &&
      ((item.type === "agentMessage" || item.type === "plan")
        ? (typeof item.text !== "string" || (!item.text && event.status === "inProgress"))
        : item.type === "reasoning"
        ? (!Array.isArray(item.summary) || item.summary.length === 0)
        : false)
    );
    this.recordFileChanges(st, event);
    this.pushEvent(
      st,
      event,
      reusedPriorText ? priorStat!.totalChars : undefined,
      reusedPriorText ? priorStat!.truncated : false
    );
  }

  private handleNotification(notif: JsonRpcNotification): void {
    const { method, params } = notif;

    if (method === "account/rateLimits/updated") {
      this.ingestRateLimits(params);
      return;
    }

    const threadId = typeof params.threadId === "string"
      ? params.threadId
      : typeof (params.thread as Record<string, unknown> | undefined)?.id === "string"
      ? String((params.thread as Record<string, unknown>).id)
      : null;

    if (!threadId || method === "item/reasoning/textDelta" || method.startsWith("rawResponse")) return;
    if (method === "thread/archived") {
      this.removeThread(threadId);
      return;
    }
    const st = this.getOrCreateThread(threadId);

    if (method === "thread/started") {
      const thread = startedThread.parse(params.thread);
      for (const turn of thread.turns) {
        for (const item of turn.items) itemFields[item.type]?.parse(item);
      }
      this.ingestSubscribedThread(thread);
      return;
    }

    if (method === "thread/closed") {
      st.subscribed = false;
      return;
    }

    if (method === "thread/name/updated") {
      if (typeof params.threadName === "string") st.name = params.threadName;
      if (typeof params.name === "string") st.name = params.name;
      return;
    }

    if (method === "thread/compacted") {
      st.compactions += 1;
      return;
    }

    if (method === "thread/status/changed") {
      const { type: t } = threadStatus.parse(params.status);
      if (t === "active") st.status = "running";
      else if (t === "idle" && st.status === "running" && !st.activeTurnId) {
        st.status = "idle";
        this.notifyWaiters(threadId);
      } else if (t === "systemError") {
        st.status = "failed";
        st.activeTurnId = null;
        st.finishedAtMs = Date.now();
        this.recordLiveTurnUpdate(st);
        this.notifyWaiters(threadId);
      }
      return;
    }

    if (method === "turn/started") {
      const turn = turnEnvelope.parse(params.turn);
      st.subscribed = true;
      this.recordTurnStart(threadId, turn.id);
      return;
    }

    if (method === "turn/completed") {
      const { id: turnId, status: turnStatus, error } = completedTurn.parse(params.turn);
      const doneTurns = this.completedTurns.get(st) ?? new Set<string>();
      this.completedTurns.set(st, doneTurns);
      doneTurns.delete(turnId);
      doneTurns.add(turnId);
      this.trimCompletedTurns(st, doneTurns);

      const finalized = this.finalizedTurns.get(st) ?? new Set<string>();
      this.finalizedTurns.set(st, finalized);
      const alreadyFinalized = finalized.has(turnId);
      const lastTurnId = this.lastTurnIds.get(st);
      const supersededByNewerCompleted = Boolean(
        lastTurnId && lastTurnId !== turnId && st.activeTurnId === null && doneTurns.has(lastTurnId)
      );
      if (alreadyFinalized || supersededByNewerCompleted || (st.activeTurnId && st.activeTurnId !== turnId)) {
        this.notifyWaiters(threadId);
        return;
      }
      finalized.add(turnId);
      this.trimCompletedTurns(st, finalized);
      if (lastTurnId !== turnId) {
        this.lastTurnIds.set(st, turnId);
        st.turnCount++;
      }
      st.activeTurnId = null;
      st.finishedAtMs = Date.now();
      st.lastAccessedAtMs = st.finishedAtMs;
      this.recordLiveTurnUpdate(st);
      this.pendingSteers.delete(threadId);
      if (turnStatus === "interrupted") st.status = "interrupted";
      else if (turnStatus === "failed") {
        st.status = "failed";
        if (error?.message) {
          st.lastError = error.message;
          this.pushEvent(st, {
            id: `err_${Date.now()}_${this.seqCounter}`,
            turnId,
            kind: "error",
            status: "failed",
            text: st.lastError,
            startedAtMs: Date.now(),
            completedAtMs: Date.now(),
          });
        }
      } else {
        st.status = "idle";
      }
      this.appendSessionLedger(st);
      this.notifyWaiters(threadId);
      this.pruneThreads();
      return;
    }

    if (method === "error") {
      const errObj = (params.error ?? params) as Record<string, unknown>;
      const message = String(errObj.message ?? JSON.stringify(errObj));
      const turnId = z.string().nullish().parse(params.turnId);
      this.pushEvent(st, {
        id: `err_${Date.now()}_${this.seqCounter}`,
        turnId: turnId || st.activeTurnId || "",
        kind: "error",
        status: "failed",
        text: message,
        startedAtMs: Date.now(),
        completedAtMs: Date.now(),
      });
      if (!params.willRetry && (!turnId || turnId === st.activeTurnId)) {
        st.lastError = message;
        this.pendingSteers.delete(threadId);
        st.status = "failed";
        st.activeTurnId = null;
        st.finishedAtMs = Date.now();
        this.recordLiveTurnUpdate(st);
        this.notifyWaiters(threadId);
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const tu = (params.tokenUsage ?? {}) as Record<string, unknown>;
      const total = (tu.total ?? {}) as Record<string, unknown>;
      const last = (tu.last ?? total) as Record<string, unknown>;
      const totalIn = Number(total.inputTokens ?? 0);
      const totalCached = Number(total.cachedInputTokens ?? 0);
      const lastIn = Number(last.inputTokens ?? 0);
      const lastCached = Number(last.cachedInputTokens ?? 0);
      const ctxWin = typeof tu.modelContextWindow === "number" && tu.modelContextWindow > 0
        ? tu.modelContextWindow
        : st.tokenUsage.modelContextWindow ?? null;
      st.tokenUsage = {
        totalInput: totalIn,
        totalCached,
        totalOutput: Number(total.outputTokens ?? 0),
        totalReasoning: Number(total.reasoningOutputTokens ?? 0),
        lastInput: lastIn,
        lastCached,
        cacheHitPct: computeCacheHitPct(totalCached, totalIn, lastCached, lastIn),
        modelContextWindow: ctxWin,
      };
      return;
    }

    if (method === "turn/diff/updated") {
      const { turnId, diff } = z.object({ turnId: z.string().min(1), diff: z.string() }).parse(params);
      const entry = this.cacheTurnDiff(st, turnId);
      entry.full = truncateBytes(diff, MAX_TURN_DIFF_BYTES);
      const files = parseUnifiedDiffByFile(diff);
      entry.changedFiles = Object.keys(files);
      entry.fullFiles.clear();
      for (const [file, patch] of Object.entries(files)) this.cacheFileDiff(entry.fullFiles, file, patch);
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const turnId = z.string().min(1).parse(params.turnId);
      const item = itemEnvelope.parse(params.item);
      itemFields[item.type]?.parse(item);
      const started = method === "item/started";
      this.ingestThreadItem(
        st, turnId, item, started ? "inProgress" : "completed",
        started && typeof params.startedAtMs === "number" ? params.startedAtMs : undefined,
        started ? undefined : typeof params.completedAtMs === "number" ? params.completedAtMs : Date.now(),
      );
      return;
    }

    const kind = deltaKinds.get(method);
    if (!kind) return;
    const id = z.string().min(1).parse(params.itemId);
    const turnId = z.string().min(1).parse(params.turnId);
    const prior = st.events.find((event) => event.id === id);
    const delta = method === "item/reasoning/summaryPartAdded"
      ? (Number(params.summaryIndex) > 0 && prior?.text ? "\n\n" : "")
      : z.string().parse(params.delta);
    if (!delta || (kind === "reasoning" && !prior?.text && !delta.trim())) return;
    if (kind === "command") {
      this.pushEvent(st, {
        id, kind, turnId, status: prior?.status ?? "inProgress",
        startedAtMs: prior?.startedAtMs ?? Date.now(),
        output: truncateTail((prior?.output ?? "") + delta),
      });
      return;
    }
    const prevStat = this.textStats.get(st)?.get(id);
    const rawTotalChars = (prevStat?.totalChars ?? prior?.text?.length ?? 0) + delta.length;
    const baseText = prevStat?.truncated && prior?.text?.startsWith(TRUNCATED)
      ? prior.text.slice(TRUNCATED.length)
      : (prior?.text ?? "");
    const nextText = baseText + delta;
    this.pushEvent(
      st,
      {
        id, kind, turnId, status: prior?.status ?? "inProgress",
        startedAtMs: prior?.startedAtMs ?? Date.now(),
        text: nextText,
      },
      rawTotalChars,
      Boolean(prevStat?.truncated)
    );
  }

  private appendSessionLedger(st: ThreadState): void {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const entry = {
        ts: new Date().toISOString(),
        session_id: st.id,
        role: st.role,
        model: st.model,
        effort: st.effort,
        sandbox: st.sandbox,
        lean: true,
        source: "mcp-app-server",
        timed_out: false,
        cwd: st.cwd,
        usage: {
          input_tokens: st.tokenUsage.totalInput,
          cached_input_tokens: st.tokenUsage.totalCached,
          output_tokens: st.tokenUsage.totalOutput,
          reasoning_output_tokens: st.tokenUsage.totalReasoning,
        },
        preview: (st.name || st.preview || "").slice(0, 120),
      };
      fs.appendFileSync(SESSIONS_LOG, JSON.stringify(entry) + "\n", "utf8");
    } catch (error) {
      console.error(`Could not append Codex session ledger: ${error}`);
    }
  }

  public getTargetTurnId(st: ThreadState): string | null {
    return st.activeTurnId ?? this.lastTurnIds.get(st) ?? null;
  }

  public async summarizeForModelAsync(
    st: ThreadState, maxMessageChars = 24000, targetTurnId = this.getTargetTurnId(st)
  ): Promise<Record<string, unknown>> {
    const gitStatus = st.cwd && st.sandbox !== "read-only" ? getGitStatusShort(st.cwd) : null;
    const candidates = st.events.filter((event) => (event.kind === "message" || event.kind === "review") &&
      event.text && (targetTurnId === null || event.turnId === targetTurnId));
    const lastEvent = candidates.filter((event) => event.kind === "review" || event.phase === "final_answer").at(-1) ??
      candidates.at(-1);
    const lastMessage = lastEvent?.text ?? "";
    const textStat = lastEvent ? this.textStats.get(st)?.get(lastEvent.id) : undefined;
    const totalChars = Math.max(lastMessage.length, textStat?.totalChars ?? 0);
    const messageTruncated = Boolean(textStat?.truncated) || lastMessage.length > maxMessageChars;
    const recentCommands = st.events
      .filter((e) => e.kind === "command")
      .slice(-5)
      .map((c) => ({
        command: (c.command ?? "").slice(0, 140),
        status: c.status,
        exitCode: c.exitCode,
        durationMs: c.durationMs,
      }));
    const summary = {
      thread_id: st.id,
      title: st.name || st.preview.slice(0, 60) || st.id.slice(0, 8),
      status: st.status,
      active_turn_id: st.activeTurnId,
      role: st.role,
      model: st.model,
      effort: st.effort,
      sandbox: st.sandbox,
      cwd: st.cwd,
      turn_count: st.turnCount,
      compactions: st.compactions,
      events_count: st.events.length,
      token_usage: st.tokenUsage,
      changed_files: this.getTurnDiff(st).changedFiles.slice(0, 40),
      recent_commands: recentCommands,
      last_message: lastMessage.slice(0, maxMessageChars),
      last_message_total_chars: totalChars,
      last_message_truncated: messageTruncated,
      last_error: st.lastError,
      rate_limits: this.rateLimits,
    };
    return { ...summary, git_status: (await gitStatus)?.slice(0, 40) ?? null };
  }
}
