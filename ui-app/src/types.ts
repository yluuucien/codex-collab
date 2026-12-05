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

export interface BridgeStatus {
  connected: boolean;
  codexExe: string | null;
  userAgent: string | null;
  lastError: string | null;
}

export interface ThreadBase {
  id: string;
  name: string;
  preview: string;
  cwd: string;
  projectName: string;
  role: string;
  model: string;
  effort: string;
  sandbox: string;
  status: "running" | "idle" | "interrupted" | "failed" | "notLoaded";
  activeTurnId: string | null;
  turnCount: number;
  compactions: number;
  createdAt: number;
  updatedAt: number;
}

export interface DashboardThread extends ThreadBase {
  lastInput: number;
  cacheHitPct: number;
  changedFilesCount: number;
}

export interface ThreadDetail extends ThreadBase {
  tokenUsage: TokenUsageState;
  changedFiles: string[];
  lastError: string | null;
}

export interface DashboardPayload {
  bridge: BridgeStatus;
  rateLimits: RateLimitsState | null;
  rateLimitsError?: string | null;
  threads: DashboardThread[];
  serverTimeMs: number;
}

export interface ThreadDetailPayload {
  thread: ThreadDetail;
  events: TimelineEvent[];
  fullSync: boolean;
  latestSeq: number;
  generation?: string;
  retainedEventIds?: string[];
  rateLimits: RateLimitsState | null;
}

export interface FileDiffPayload {
  thread_id: string;
  file_path: string | null;
  diff: string;
  source?: "turn" | "git" | "none";
  turn_id?: string | null;
  all_changed_files: string[];
}
