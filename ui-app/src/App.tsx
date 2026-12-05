import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCode2,
  GitBranch,
  Globe,
  Layers,
  Minimize2,
  PanelLeft,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { dict, type Lang } from "./i18n";
import { MarkdownText } from "./MarkdownText";
import type {
  DashboardPayload,
  DashboardThread,
  FileDiffPayload,
  RateLimitsState,
  ThreadDetailPayload,
  TimelineEvent,
} from "./types";

function CodexCollabLogo({ size = 18 }: { size?: number }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width={size} height={size} style={{ flexShrink: 0 }}>
      <defs>
        <linearGradient id="cc-bg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#1E293B" />
          <stop offset="100%" stopColor="#0F172A" />
        </linearGradient>
        <linearGradient id="cc-a" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#818CF8" />
        </linearGradient>
        <linearGradient id="cc-b" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#34D399" />
          <stop offset="100%" stopColor="#10B981" />
        </linearGradient>
      </defs>
      <rect x="12" y="12" width="104" height="104" rx="24" fill="url(#cc-bg)" stroke="#334155" strokeWidth="2.5" />
      <path d="M44 40 L52 56 L68 64 L52 72 L44 88 L36 72 L20 64 L36 56 Z" fill="url(#cc-a)" />
      <path d="M78 46 L94 64 L78 82" fill="none" stroke="url(#cc-b)" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="88" y1="82" x2="104" y2="82" stroke="url(#cc-b)" strokeWidth="6.5" strokeLinecap="round" />
      <circle cx="67" cy="64" r="4.5" fill="#F8FAFC" />
    </svg>
  );
}

function formatTokens(n: number): string {
  if (!n || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatDuration(ms?: number | null): string {
  if (ms === null || ms === undefined || ms < 0) return "";
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${s}s`;
}

function formatTimeShort(epochSec: number): string {
  if (!epochSec) return "";
  const d = new Date(epochSec * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

function encodeUriSegments(parts: string[]): string {
  return parts.map((seg) => encodeURIComponent(seg)).join("/");
}

function toFileUri(rawPath: string, cwd?: string): string {
  const isUnc = (p: string) => /^\\\\[^\\/]+[\\/][^\\/]/.test(p) || /^\/\/[^/]+\/[^/]/.test(p);
  const isDrive = (p: string) => /^[a-zA-Z]:[\\/]/.test(p);
  const isPosixAbs = (p: string) => p.startsWith("/") && !p.startsWith("//");

  // Detect POSIX absolute paths BEFORE trimming or touching backslashes (backslashes & trailing spaces are valid POSIX filename chars)
  if (isPosixAbs(rawPath)) {
    const rest = rawPath.replace(/^\/+/, "");
    return `file:///${encodeUriSegments(rest.split("/"))}`;
  }

  let full = rawPath;
  const cwdIsPosix = Boolean(cwd && isPosixAbs(cwd));
  if (!isUnc(full) && !isDrive(full) && cwd) {
    if (cwdIsPosix) {
      const cleanCwd = cwd.replace(/\/+$/, "");
      const cleanRel = full.replace(/^\/+/, "");
      full = `${cleanCwd}/${cleanRel}`;
      const rest = full.replace(/^\/+/, "");
      return `file:///${encodeUriSegments(rest.split("/"))}`;
    }
    const cleanCwd = cwd.trim().replace(/[\\/]+$/, "");
    const cleanRel = full.trim().replace(/^[\\/]+/, "");
    const sep = cleanCwd.includes("\\") ? "\\" : "/";
    full = `${cleanCwd}${sep}${cleanRel}`;
  } else {
    full = full.trim();
  }

  if (isUnc(full)) {
    const normalized = full.replace(/\\/g, "/").replace(/^\/+/, "");
    const [host, ...rest] = normalized.split("/");
    return `file://${host}/${encodeUriSegments(rest)}`;
  }

  if (isDrive(full)) {
    const drive = full.slice(0, 2);
    const rest = full.slice(2).replace(/\\/g, "/").replace(/^\/+/, "");
    const encoded = rest ? encodeUriSegments(rest.split("/")) : "";
    return `file:///${drive}/${encoded}`;
  }

  const normalized = full.replace(/\\/g, "/").replace(/^\/+/, "");
  return `file:///${encodeUriSegments(normalized.split("/"))}`;
}

function shortenCommand(cmd: string): string {
  return cmd
    .replace(/^"[^"]*powershell\.exe"\s+-Command\s+/i, "")
    .replace(/^'(.+)'$/s, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

interface McpToolResultLike {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
}

function extractResultText(res: unknown): string {
  if (!res || typeof res !== "object") return "";
  const content = (res as McpToolResultLike).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function getStructured<T>(res: unknown): T | null {
  if (!res || typeof res !== "object") return null;
  const obj = res as McpToolResultLike;
  return (obj.structuredContent as T) ?? null;
}

function mergeTimelineEvents(
  prev: TimelineEvent[],
  incoming: TimelineEvent[],
  retainedEventIds?: string[]
): TimelineEvent[] {
  // Preserve reference identity when poll returned no new/changed events and the retained window is unchanged
  if (incoming.length === 0) {
    if (!Array.isArray(retainedEventIds)) return prev;
    if (
      retainedEventIds.length === prev.length &&
      retainedEventIds.every((id, idx) => prev[idx]?.id === id)
    ) {
      return prev;
    }
  }

  const map = new Map<string, TimelineEvent>();
  for (const e of prev) map.set(e.id, e);
  for (const e of incoming) map.set(e.id, e);

  if (Array.isArray(retainedEventIds)) {
    const ordered: TimelineEvent[] = [];
    const seen = new Set<string>();
    for (const id of retainedEventIds) {
      const ev = map.get(id);
      if (ev) {
        ordered.push(ev);
        seen.add(id);
      }
    }
    for (const ev of incoming) {
      if (!seen.has(ev.id)) {
        ordered.push(ev);
        seen.add(ev.id);
      }
    }
    return ordered;
  }

  const sorted = Array.from(map.values()).sort((a, b) => a.startedAtMs - b.startedAtMs || a.seq - b.seq);
  return sorted.length > 400 ? sorted.slice(sorted.length - 400) : sorted;
}

type TimelineRenderNode =
  | { type: "single"; event: TimelineEvent }
  | { type: "group"; id: string; items: TimelineEvent[] };

function isGroupableStep(ev: TimelineEvent): boolean {
  return ev.kind === "command" || ev.kind === "tool" || ev.kind === "search";
}

function groupTimelineEvents(events: TimelineEvent[]): TimelineRenderNode[] {
  const nodes: TimelineRenderNode[] = [];
  let run: TimelineEvent[] = [];

  const flushRun = () => {
    if (run.length >= 2) {
      nodes.push({ type: "group", id: `grp_${run[0].id}`, items: run });
    } else if (run.length === 1) {
      nodes.push({ type: "single", event: run[0] });
    }
    run = [];
  };

  for (const ev of events) {
    if (isGroupableStep(ev)) {
      run.push(ev);
    } else {
      flushRun();
      nodes.push({ type: "single", event: ev });
    }
  }
  flushRun();
  return nodes;
}

export default function App() {
  const [lang, setLang] = useState<Lang>("zh");
  const t = dict[lang];

  const appRef = useRef<McpApp | null>(null);
  const [connected, setConnected] = useState(false);
  const [canSendMessage, setCanSendMessage] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [follow, setFollow] = useState(true);

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "running">("all");
  const [dashboard, setDashboard] = useState<DashboardPayload | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ThreadDetailPayload["thread"] | null>(null);
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [rateLimits, setRateLimits] = useState<RateLimitsState | null>(null);

  const latestSeqRef = useRef<number>(0);
  const generationRef = useRef<string | undefined>(undefined);
  const selectedIdRef = useRef<string | null>(null);
  const dashInFlightRef = useRef(false);
  const detailReqSeqRef = useRef(0);
  const detailPollInFlightRef = useRef(false);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const autoScrollingRef = useRef(false);

  const [expandedCmds, setExpandedCmds] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [expandedReasons, setExpandedReasons] = useState<Record<string, boolean>>({});
  const [steerText, setSteerText] = useState("");
  const [hostText, setHostText] = useState("");
  const [busyAction, setBusyAction] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [diffModal, setDiffModal] = useState<{
    path: string;
    rawPath?: string;
    diff: string;
    source?: "turn" | "git" | "none";
    turnId?: string | null;
    requestedTurnId?: string | null;
  } | null>(null);
  const diffReqSeqRef = useRef(0);
  const langRef = useRef<Lang>(lang);

  selectedIdRef.current = selectedId;
  langRef.current = lang;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 2400);
  }, []);

  const callTool = useCallback(async <T,>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
    const app = appRef.current;
    const strings = dict[langRef.current];
    if (!app) throw new Error(strings.bridgeOffline);
    const res = (await app.callServerTool({ name, arguments: args })) as McpToolResultLike;
    if (res?.isError) {
      throw new Error(extractResultText(res) || strings.actionFailed);
    }
    const structured = getStructured<T>(res);
    if (structured === null) {
      throw new Error(extractResultText(res) || strings.actionFailed);
    }
    return structured;
  }, []);

  const fetchDashboard = useCallback(async () => {
    if (!connected || dashInFlightRef.current) return;
    dashInFlightRef.current = true;
    try {
      const data = await callTool<DashboardPayload>("app_get_dashboard", {
        search: search || undefined,
        status_filter: statusFilter,
      });
      setDashboard(data);
      if (data.rateLimits) setRateLimits(data.rateLimits);
      if (!selectedIdRef.current && data.threads.length > 0) {
        setSelectedId(data.threads[0].id);
      }
    } catch {
      // ignore transient poll failures
    } finally {
      dashInFlightRef.current = false;
    }
  }, [connected, callTool, search, statusFilter]);

  const fetchThreadDetail = useCallback(
    async (threadId: string, full: boolean) => {
      if (!connected || selectedIdRef.current !== threadId) return;
      if (!full && detailPollInFlightRef.current) return;
      const reqSeq = ++detailReqSeqRef.current;
      if (!full) detailPollInFlightRef.current = true;
      try {
        const data = await callTool<ThreadDetailPayload>("app_get_thread_detail", {
          thread_id: threadId,
          after_seq: full ? 0 : latestSeqRef.current,
          generation: full ? undefined : generationRef.current,
        });
        if (reqSeq !== detailReqSeqRef.current || selectedIdRef.current !== threadId) return;
        setDetail(data.thread);
        if (data.rateLimits) setRateLimits(data.rateLimits);
        if (data.fullSync) {
          setEvents(data.events);
          latestSeqRef.current = data.latestSeq;
          generationRef.current = data.generation;
        } else {
          if (data.generation) generationRef.current = data.generation;
          if (data.events.length > 0 || Array.isArray(data.retainedEventIds)) {
            setEvents((prev) => mergeTimelineEvents(prev, data.events, data.retainedEventIds));
          }
          if (data.latestSeq > latestSeqRef.current) {
            latestSeqRef.current = data.latestSeq;
          }
        }
      } catch {
        // ignore transient poll errors
      } finally {
        if (!full) detailPollInFlightRef.current = false;
      }
    },
    [connected, callTool]
  );

  // Connect MCP App SDK (with StrictMode / unmount cleanup)
  useEffect(() => {
    let disposed = false;
    const app = new McpApp({ name: "Codex Collab", version: "2.0.0" }, {});
    appRef.current = app;

    app.ontoolinput = ({ arguments: args }) => {
      if (disposed) return;
      const tid = typeof args?.thread_id === "string" ? args.thread_id : null;
      if (tid) setSelectedId(tid);
    };

    app.ontoolresult = (res) => {
      if (disposed) return;
      const sc = getStructured<{ activeThreadId?: string | null; thread_id?: string | null }>(res);
      const tid = sc?.activeThreadId ?? sc?.thread_id ?? null;
      if (tid) setSelectedId(tid);
    };

    app.onhostcontextchanged = (ctx) => {
      if (disposed) return;
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    void (async () => {
      try {
        await app.connect();
        if (disposed) {
          void app.close().catch(() => {});
          return;
        }
        const ctx = app.getHostContext();
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
        const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
        setCanSendMessage(Boolean(caps?.message));
        setConnected(true);
      } catch {
        // running standalone outside host
      }
    })();

    return () => {
      disposed = true;
      if (appRef.current === app) appRef.current = null;
      setConnected(false);
      void app.close().catch(() => {});
    };
  }, []);

  // Load dashboard on connect & filter changes
  useEffect(() => {
    if (!connected) return;
    void fetchDashboard();
  }, [connected, fetchDashboard]);

  // Reset per-thread transient UI state ONLY when the selected thread ID actually changes
  useEffect(() => {
    latestSeqRef.current = 0;
    generationRef.current = undefined;
    detailReqSeqRef.current += 1;
    diffReqSeqRef.current += 1;
    detailPollInFlightRef.current = false;
    setDetail(null);
    setEvents([]);
    setDiffModal(null);
    setSteerText("");
    setHostText("");
    setExpandedGroups({});
    setExpandedCmds({});
    setExpandedReasons({});
  }, [selectedId]);

  // Fetch full thread detail when connected or selection changes
  useEffect(() => {
    if (!connected || !selectedId) return;
    void fetchThreadDetail(selectedId, true);
  }, [connected, selectedId, fetchThreadDetail]);

  const activeDetail = detail && detail.id === selectedId ? detail : null;
  const isRunning = activeDetail?.status === "running";
  const anyRunning = dashboard?.threads.some((th) => th.status === "running") ?? false;

  // Separate polling effects with stable primitive deps so dashboard refresh never starves detail polling
  useEffect(() => {
    if (!connected) return;
    const detailTimer = setInterval(() => {
      if (selectedIdRef.current) {
        void fetchThreadDetail(selectedIdRef.current, false);
      }
    }, isRunning ? 1300 : 4500);
    return () => clearInterval(detailTimer);
  }, [connected, isRunning, fetchThreadDetail]);

  useEffect(() => {
    if (!connected) return;
    const dashTimer = setInterval(() => {
      void fetchDashboard();
    }, anyRunning || isRunning ? 4000 : 10000);
    return () => clearInterval(dashTimer);
  }, [connected, anyRunning, isRunning, fetchDashboard]);

  // Auto-follow scroll (only scrolls when follow is ON and events genuinely changed)
  useEffect(() => {
    const el = timelineRef.current;
    if (!follow || !el) return;
    autoScrollingRef.current = true;
    el.scrollTop = el.scrollHeight;
    requestAnimationFrame(() => {
      autoScrollingRef.current = false;
    });
  }, [events, follow]);

  // Automatically pause follow when user scrolls up to browse history
  const handleTimelineScroll = useCallback(() => {
    if (autoScrollingRef.current) return;
    const el = timelineRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 48 && follow) {
      setFollow(false);
    }
  }, [follow]);

  // Group threads by projectName
  const groupedThreads = useMemo(() => {
    const groups = new Map<string, DashboardThread[]>();
    for (const th of dashboard?.threads ?? []) {
      const key = th.projectName || "(default)";
      const arr = groups.get(key) ?? [];
      arr.push(th);
      groups.set(key, arr);
    }
    return Array.from(groups.entries());
  }, [dashboard?.threads]);

  const visibleEvents = useMemo(
    () => events.filter((ev) => !(ev.kind === "reasoning" && !ev.text?.trim())),
    [events]
  );

  const renderNodes = useMemo(() => groupTimelineEvents(visibleEvents), [visibleEvents]);

  const renderSingleEvent = (ev: TimelineEvent) => {
    if (ev.kind === "command") {
      const open = Boolean(expandedCmds[ev.id]);
      const badgeCls =
        ev.status === "inProgress"
          ? "run"
          : ev.exitCode === 0 || (ev.status === "completed" && ev.exitCode === null)
          ? "ok"
          : "fail";
      const badgeText =
        ev.status === "inProgress"
          ? t.cmdRunning
          : badgeCls === "ok"
          ? `${t.passed} ${formatDuration(ev.durationMs)}`
          : `${t.exited} ${ev.exitCode ?? -1} · ${formatDuration(ev.durationMs)}`;
      return (
        <div className="cmd-card" key={ev.id}>
          <button
            className="cmd-row"
            onClick={() => setExpandedCmds((prev) => ({ ...prev, [ev.id]: !prev[ev.id] }))}
          >
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Terminal size={12} color="var(--fg-3)" />
            <span className="cmd-text">$ {shortenCommand(ev.command || "")}</span>
            <span className={`cmd-badge ${badgeCls}`}>{badgeText}</span>
          </button>
          {open && (
            <div className="cmd-body">
              {ev.command}
              {ev.output ? `\n\n${ev.output}` : ""}
            </div>
          )}
        </div>
      );
    }

    if (ev.kind === "file" && ev.changes && ev.changes.length > 0) {
      const fileStatusBadge =
        ev.status === "failed"
          ? { cls: "fail", text: t.fileFailed }
          : ev.status === "declined"
          ? { cls: "fail", text: t.fileDeclined }
          : ev.status === "inProgress"
          ? { cls: "run", text: t.filePending }
          : null;
      return (
        <div className="file-card" key={ev.id}>
          {ev.changes.map((ch, idx) => {
            const k = ch.kind.toLowerCase();
            const tagCls = k.includes("add") || k.includes("create") ? "add" : k.includes("del") ? "delete" : "update";
            const tagTxt = tagCls === "add" ? t.fileAdd : tagCls === "delete" ? t.fileDelete : t.fileUpdate;
            return (
              <div className="file-row" key={`${ev.id}_${idx}`}>
                <div className="file-left">
                  <span className={`file-tag ${tagCls}`}>{tagTxt}</span>
                  {fileStatusBadge && (
                    <span className={`cmd-badge ${fileStatusBadge.cls}`}>{fileStatusBadge.text}</span>
                  )}
                  <FileCode2 size={13} color="var(--fg-3)" />
                  <span className="file-path" title={ch.path}>{ch.path}</span>
                </div>
                <div className="file-actions">
                  <button
                    className="icon-btn"
                    onClick={() => handleOpenDiff(ch.path, { turnId: ev.turnId || undefined, inlineDiff: ch.diff })}
                  >
                    {t.viewDiff}
                  </button>
                  <button
                    className="icon-btn"
                    onClick={() => handleOpenFileInAux(ch.path, { turnId: ev.turnId || undefined, inlineDiff: ch.diff })}
                  >
                    {t.openFile}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      );
    }

    if (ev.kind === "tool") {
      const open = Boolean(expandedCmds[ev.id]);
      const badgeCls =
        ev.status === "inProgress"
          ? "run"
          : ev.status === "completed"
          ? "ok"
          : "fail";
      const badgeText =
        ev.status === "inProgress"
          ? t.cmdRunning
          : ev.status === "completed"
          ? `${t.passed}${ev.durationMs != null ? ` ${formatDuration(ev.durationMs)}` : ""}`
          : `${t.failed}${ev.durationMs != null ? ` · ${formatDuration(ev.durationMs)}` : ""}`;
      return (
        <div className="cmd-card" key={ev.id}>
          <button
            className="cmd-row"
            onClick={() => setExpandedCmds((prev) => ({ ...prev, [ev.id]: !prev[ev.id] }))}
          >
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Wrench size={12} color="var(--fg-3)" />
            <span className="cmd-text">{ev.title || t.toolTag}</span>
            <span className={`cmd-badge ${badgeCls}`}>{badgeText}</span>
          </button>
          {open && ev.text && <div className="cmd-body">{ev.text}</div>}
        </div>
      );
    }

    if (ev.kind === "reasoning") {
      const open = Boolean(expandedReasons[ev.id]);
      return (
        <div className="reason-card" key={ev.id}>
          <button
            className="reason-toggle"
            onClick={() => setExpandedReasons((prev) => ({ ...prev, [ev.id]: !prev[ev.id] }))}
          >
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>{t.reasoningTag}</span>
          </button>
          {open && ev.text && (
            <div style={{ marginTop: 6 }}>
              <MarkdownText text={ev.text} />
            </div>
          )}
        </div>
      );
    }

    if (ev.kind === "steer") {
      return (
        <div className="msg-card steer" key={ev.id}>
          <div className="msg-label">
            <Sparkles size={11} />
            <span>{t.steerTag}</span>
          </div>
          <div>{ev.text}</div>
        </div>
      );
    }

    if (ev.kind === "error") {
      return (
        <div className="msg-card error" key={ev.id}>
          {ev.text}
        </div>
      );
    }

    if (ev.kind === "search" || ev.kind === "compaction") {
      return (
        <div className="chip" key={ev.id} style={{ alignSelf: "flex-start" }}>
          <span>{ev.kind === "search" ? `${t.searchTag}: ${ev.title}` : ev.title}</span>
        </div>
      );
    }

    return (
      <div className={`msg-card ${ev.kind === "user" ? "user" : ""}`} key={ev.id}>
        {ev.kind === "plan" && <div className="msg-label">{t.planTag}</div>}
        {ev.kind === "user" ? ev.text : <MarkdownText text={ev.text || ""} />}
      </div>
    );
  };

  const handleSteer = async () => {
    const target = activeDetail;
    if (!target || !steerText.trim() || busyAction) return;
    const targetId = target.id;
    setBusyAction(true);
    try {
      const res = await callTool<{ ok?: boolean; mode?: "steered" | "resumed"; message?: string }>("app_steer_thread", {
        thread_id: targetId,
        instruction: steerText.trim(),
      });
      if (res.ok !== true) throw new Error(res.message || t.actionFailed);
      if (selectedIdRef.current === targetId) {
        setSteerText("");
        void fetchThreadDetail(targetId, false);
      }
      showToast(res.mode === "steered" ? t.steeredToast : t.resumedToast);
      void fetchDashboard();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleInterrupt = async () => {
    const target = activeDetail;
    if (!target || busyAction) return;
    const targetId = target.id;
    setBusyAction(true);
    try {
      const res = await callTool<{ ok?: boolean; message?: string }>("app_interrupt_thread", { thread_id: targetId });
      if (res.ok !== true) throw new Error(res.message || t.actionFailed);
      showToast(t.interruptedToast);
      if (selectedIdRef.current === targetId) {
        void fetchThreadDetail(targetId, false);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleSendToHost = async () => {
    const app = appRef.current;
    const target = activeDetail;
    if (!app || !canSendMessage || !target) return;
    const targetId = target.id;
    const shortId = targetId.slice(0, 8);
    const title = target.name || target.preview.slice(0, 40) || shortId;
    const note = hostText.trim() || (lang === "zh" ? "请查看该 Codex 线程的当前进展并决定下一步。" : "Please review this Codex thread's progress and decide next steps.");
    const text = `[${t.hostSummaryPrefix} ${title} (${shortId})] ${note}`;
    try {
      const res = (await app.sendMessage({ role: "user", content: [{ type: "text", text }] })) as McpToolResultLike | undefined;
      if (res?.isError) {
        throw new Error(extractResultText(res) || t.actionFailed);
      }
      if (selectedIdRef.current === targetId) {
        setHostText("");
      }
      showToast(t.hostSentToast);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const closeDiffModal = useCallback(() => {
    diffReqSeqRef.current += 1;
    setDiffModal(null);
  }, []);

  const handleOpenDiff = async (
    filePath?: string,
    opts?: { turnId?: string; inlineDiff?: string; source?: "auto" | "turn" | "git" }
  ) => {
    const target = activeDetail;
    if (!target) return;
    const targetId = target.id;
    const reqSeq = ++diffReqSeqRef.current;
    const hasInlinePreview = Boolean(opts?.inlineDiff && opts.inlineDiff.trim()) && opts?.source !== "git";
    if (hasInlinePreview) {
      setDiffModal({
        path: filePath || t.diffTitle,
        rawPath: filePath,
        diff: opts!.inlineDiff!,
        source: "turn",
        turnId: opts?.turnId ?? null,
        requestedTurnId: opts?.turnId ?? null,
      });
    }
    try {
      const args: Record<string, unknown> = {
        thread_id: targetId,
        file_path: filePath,
      };
      if (opts?.turnId) args.turn_id = opts.turnId;
      if (opts?.source) args.source = opts.source;
      const data = await callTool<FileDiffPayload>("app_get_file_diff", args);
      if (reqSeq !== diffReqSeqRef.current || selectedIdRef.current !== targetId) return;
      if (hasInlinePreview && !data.diff) return;
      setDiffModal({
        path: filePath || t.diffTitle,
        rawPath: filePath,
        diff: data.diff || "",
        source: data.source,
        turnId: data.turn_id ?? (opts?.source === "git" ? null : opts?.turnId ?? null),
        requestedTurnId: opts?.source === "git" ? null : opts?.turnId ?? null,
      });
    } catch (err) {
      if (reqSeq === diffReqSeqRef.current && selectedIdRef.current === targetId && !hasInlinePreview) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const handleOpenFileInAux = async (
    filePath: string,
    opts?: { turnId?: string; inlineDiff?: string }
  ) => {
    const app = appRef.current;
    const target = activeDetail;
    if (!app || !target) return;
    try {
      const res = (await (app.request as (req: Record<string, unknown>, schema: unknown) => Promise<unknown>)(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri: toFileUri(filePath, target.cwd) },
        },
        z.object({ isError: z.boolean().optional() }).passthrough()
      )) as { isError?: boolean } | undefined;
      if (res?.isError) {
        void handleOpenDiff(filePath, opts);
      }
    } catch {
      void handleOpenDiff(filePath, opts);
    }
  };

  const handleOpenInCodex = async () => {
    const target = activeDetail;
    if (!target) return;
    try {
      const res = await callTool<{ ok?: boolean; message?: string }>("app_open_in_codex", {
        thread_id: target.id,
        cwd: target.cwd,
      });
      if (res.ok !== true) throw new Error(res.message || t.actionFailed);
      showToast(res.message || t.openCodexToast);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleThreadAction = async (action: "fork" | "compact" | "archive") => {
    const target = activeDetail;
    if (!target || busyAction) return;
    const targetId = target.id;
    setBusyAction(true);
    try {
      const res = await callTool<{ ok?: boolean; new_thread_id?: string; message?: string }>("app_thread_action", {
        thread_id: targetId,
        action,
      });
      if (res.ok !== true) throw new Error(res.message || t.actionFailed);
      if (selectedIdRef.current === targetId) {
        if (action === "fork" && res.new_thread_id) {
          setSelectedId(res.new_thread_id);
        } else if (action === "archive") {
          setSelectedId(null);
          setDetail(null);
          setEvents([]);
        }
      }
      void fetchDashboard();
      showToast(`${action.toUpperCase()} OK`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const quotaSec = rateLimits?.secondary;
  const quotaPri = rateLimits?.primary;
  const quotaParts: string[] = [];
  if (quotaPri) quotaParts.push(`${t.quota5h} ${quotaPri.remainingPercent}%`);
  if (quotaSec) quotaParts.push(`${t.quota7d} ${quotaSec.remainingPercent}%`);
  const quotaText = quotaParts.length > 0 ? quotaParts.join(" · ") : null;
  const minQuotaPct =
    quotaPri && quotaSec
      ? Math.min(quotaPri.remainingPercent, quotaSec.remainingPercent)
      : quotaPri?.remainingPercent ?? quotaSec?.remainingPercent ?? null;
  const quotaClass =
    minQuotaPct !== null && minQuotaPct <= 15 ? "danger" : minQuotaPct !== null && minQuotaPct <= 35 ? "warn" : "";
  const quotaTooltip = [
    quotaPri ? `${t.quota5h}: ${quotaPri.remainingPercent}% left` : "",
    quotaSec ? `${t.quota7d}: ${quotaSec.remainingPercent}% left` : "",
    rateLimits?.planType ? `Plan: ${rateLimits.planType}` : "",
    dashboard?.rateLimitsError ? `${t.quotaError}: ${dashboard.rateLimitsError}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="shell">
      {toast && <div className="toast">{toast}</div>}

      {/* Left Sidebar */}
      <aside className={`sidebar ${sidebarOpen ? "" : "collapsed"}`}>
        <div className="sb-head">
          <div className="sb-brand">
            <div className="sb-title">
              <CodexCollabLogo size={18} />
              <span>{t.appTitle}</span>
            </div>
            <span className="ver-pill">v2.0</span>
          </div>

          <div className="search-wrap">
            <Search size={12} />
            <input
              className="search-input"
              placeholder={t.searchPlaceholder}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div className="filter-row">
            <button
              className={`filter-btn ${statusFilter === "all" ? "active" : ""}`}
              onClick={() => setStatusFilter("all")}
            >
              {t.filterAll}
            </button>
            <button
              className={`filter-btn ${statusFilter === "running" ? "active" : ""}`}
              onClick={() => setStatusFilter("running")}
            >
              {t.filterRunning}
            </button>
          </div>
        </div>

        <div className="sb-list">
          {groupedThreads.length === 0 ? (
            <div className="empty-state" style={{ paddingTop: 28 }}>
              <span>{t.emptyThreads}</span>
            </div>
          ) : (
            groupedThreads.map(([project, items]) => (
              <div key={project} style={{ marginBottom: 8 }}>
                <div className="group-hdr">
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{project}</span>
                  <span className="group-count">{items.length}</span>
                </div>
                {items.map((th) => (
                  <button
                    key={th.id}
                    className={`thread-item ${selectedId === th.id ? "selected" : ""}`}
                    onClick={() => setSelectedId(th.id)}
                  >
                    <div className="ti-top">
                      <span className={`dot ${th.status}`} />
                      <span className="ti-name">{th.name || th.preview || th.id.slice(0, 8)}</span>
                    </div>
                    <div className="ti-meta">
                      <span>{th.model.replace(/^gpt-/, "")}</span>
                      <span>{formatTimeShort(th.updatedAt)}</span>
                    </div>
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
      </aside>

      {/* Main Content */}
      <main className="main">
        <header className="topbar">
          <div className="tb-row1">
            <div className="tb-left">
              <button className="icon-btn" onClick={() => setSidebarOpen((v) => !v)} title="Toggle sidebar">
                <PanelLeft size={13} />
              </button>
              {activeDetail ? (
                <>
                  <span className={`dot ${activeDetail.status}`} />
                  <span className="tb-title" title={activeDetail.name || activeDetail.preview}>
                    {activeDetail.projectName} / {activeDetail.name || activeDetail.preview.slice(0, 48) || activeDetail.id.slice(0, 8)}
                  </span>
                </>
              ) : (
                <span className="tb-title">{selectedId ? t.loadingThread : t.appTitle}</span>
              )}
            </div>

            <div className="tb-right">
              {quotaText !== null ? (
                <span className={`quota-badge ${quotaClass}`} title={quotaTooltip}>
                  {quotaText}
                </span>
              ) : dashboard?.rateLimitsError ? (
                <span className="quota-badge warn" title={dashboard.rateLimitsError}>
                  {t.quotaError}
                </span>
              ) : null}
              <button
                className={`icon-btn ${follow ? "active" : ""}`}
                onClick={() => setFollow((v) => !v)}
                title={t.follow}
              >
                {t.follow}
              </button>
              <button
                className="icon-btn"
                onClick={() => setLang((l) => (l === "zh" ? "en" : "zh"))}
                title="Language"
              >
                <Globe size={12} />
                {lang === "zh" ? "EN" : "中"}
              </button>
              <button
                className="icon-btn"
                onClick={() => {
                  void fetchDashboard();
                  if (selectedId) void fetchThreadDetail(selectedId, true);
                }}
                title={t.refresh}
              >
                <RefreshCw size={12} />
              </button>
            </div>
          </div>

          {activeDetail && (
            <div className="tb-row2">
              <div className="metrics-strip">
                <button
                  className="chip clickable"
                  onClick={() => {
                    void navigator.clipboard?.writeText(activeDetail.id);
                    showToast(`${t.copied}: ${activeDetail.id.slice(0, 8)}`);
                  }}
                  title={activeDetail.id}
                >
                  <Copy size={11} />
                  {activeDetail.id.slice(0, 8)}
                </button>
                <button className="chip clickable" onClick={handleOpenInCodex}>
                  <ExternalLink size={11} />
                  {t.openInCodex}
                </button>
                {activeDetail.cwd && (
                  <button className="chip clickable" onClick={() => handleOpenDiff(undefined, { source: "git" })}>
                    <FileCode2 size={11} />
                    {t.workspaceDiff}
                  </button>
                )}
                <span
                  title={
                    lang === "zh"
                      ? `本轮上下文: ${formatTokens(activeDetail.tokenUsage.lastInput)}${
                          activeDetail.tokenUsage.modelContextWindow
                            ? ` / ${formatTokens(activeDetail.tokenUsage.modelContextWindow)}`
                            : ""
                        } · 累计输入: ${formatTokens(activeDetail.tokenUsage.totalInput)} · 累计缓存: ${formatTokens(
                          activeDetail.tokenUsage.totalCached
                        )} · 累计输出: ${formatTokens(activeDetail.tokenUsage.totalOutput)}`
                      : `Context: ${formatTokens(activeDetail.tokenUsage.lastInput)}${
                          activeDetail.tokenUsage.modelContextWindow
                            ? ` / ${formatTokens(activeDetail.tokenUsage.modelContextWindow)}`
                            : ""
                        } · Total In: ${formatTokens(activeDetail.tokenUsage.totalInput)} · Cached: ${formatTokens(
                          activeDetail.tokenUsage.totalCached
                        )} · Out: ${formatTokens(activeDetail.tokenUsage.totalOutput)}`
                  }
                >
                  {activeDetail.model} · {activeDetail.effort} · {activeDetail.turnCount} {t.turns} · {t.compactions} {activeDetail.compactions} ·{" "}
                  {t.context} {formatTokens(activeDetail.tokenUsage.lastInput)}
                  {activeDetail.tokenUsage.modelContextWindow
                    ? `/${formatTokens(activeDetail.tokenUsage.modelContextWindow)} (${Math.min(
                        100,
                        Math.round((activeDetail.tokenUsage.lastInput / activeDetail.tokenUsage.modelContextWindow) * 100)
                      )}%)`
                    : ""}{" "}
                  · {t.cache} {activeDetail.tokenUsage.cacheHitPct}%
                </span>
              </div>

              <div style={{ display: "flex", gap: 4 }}>
                <button className="icon-btn" onClick={() => handleThreadAction("fork")} disabled={busyAction} title={t.fork}>
                  <GitBranch size={11} />
                </button>
                <button className="icon-btn" onClick={() => handleThreadAction("compact")} disabled={busyAction} title={t.compact}>
                  <Minimize2 size={11} />
                </button>
                <button className="icon-btn" onClick={() => handleThreadAction("archive")} disabled={busyAction} title={t.archive}>
                  <Archive size={11} />
                </button>
              </div>
            </div>
          )}
        </header>

        {/* Timeline */}
        <section className="timeline" ref={timelineRef} onScroll={handleTimelineScroll}>
          {!activeDetail ? (
            <div className="empty-state">
              <Sparkles size={22} color="var(--accent)" />
              <span>
                {dashboard?.bridge.connected === false
                  ? t.bridgeOffline
                  : selectedId
                  ? t.loadingThread
                  : t.selectHint}
              </span>
            </div>
          ) : renderNodes.length === 0 ? (
            <div className="empty-state">
              <span>{t.noEvents}</span>
            </div>
          ) : (
            renderNodes.map((node) => {
              if (node.type === "single") {
                return renderSingleEvent(node.event);
              }
              const open = Boolean(expandedGroups[node.id]);
              const items = node.items;
              const runningItem = items.find((item) => item.status === "inProgress");
              const failedCount = items.filter(
                (item) =>
                  item.status === "failed" ||
                  item.status === "declined" ||
                  (item.kind === "command" &&
                    item.status === "completed" &&
                    item.exitCode !== null &&
                    item.exitCode !== undefined &&
                    item.exitCode !== 0)
              ).length;
              const passedCount = items.length - failedCount - (runningItem ? 1 : 0);
              const totalMs = items.reduce(
                (acc, item) => acc + (typeof item.durationMs === "number" && item.durationMs > 0 ? item.durationMs : 0),
                0
              );
              const runningLabel = runningItem
                ? runningItem.kind === "command"
                  ? `$ ${shortenCommand(runningItem.command || "")}`
                  : runningItem.title || t.toolTag
                : "";
              return (
                <div className={`step-group ${open ? "open" : ""}`} key={node.id}>
                  <button
                    className="step-group-hdr"
                    onClick={() => setExpandedGroups((prev) => ({ ...prev, [node.id]: !prev[node.id] }))}
                  >
                    {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <Layers size={12} color="var(--accent)" />
                    <span className="step-group-title">
                      {runningItem
                        ? `${t.stepsRunning} (${items.length} ${t.stepsUnit}): ${runningLabel}`
                        : `${t.stepsGroup} ${items.length} ${t.stepsUnit}`}
                    </span>
                    <div className="step-group-badges">
                      {runningItem && <span className="cmd-badge run">{t.cmdRunning}</span>}
                      {passedCount > 0 && (
                        <span className="cmd-badge ok">
                          {passedCount} {t.passed}
                          {totalMs > 0 ? ` · ${formatDuration(totalMs)}` : ""}
                        </span>
                      )}
                      {failedCount > 0 && (
                        <span className="cmd-badge fail">
                          {failedCount} {t.stepsFailed}
                        </span>
                      )}
                    </div>
                  </button>
                  {open && <div className="step-group-body">{items.map((item) => renderSingleEvent(item))}</div>}
                </div>
              );
            })
          )}
        </section>

        {/* Bottom Action Dock */}
        <footer className="dock">
          <div className="dock-row">
            <input
              className="dock-input"
              placeholder={isRunning ? t.steerPlaceholder : t.steerIdlePlaceholder}
              value={steerText}
              disabled={!activeDetail || busyAction}
              onChange={(e) => setSteerText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSteer();
                }
              }}
            />
            <button
              className="btn btn-primary"
              disabled={!activeDetail || !steerText.trim() || busyAction}
              onClick={handleSteer}
            >
              <Send size={12} />
              {isRunning ? t.sendSteer : t.sendResume}
            </button>
            <button
              className="btn btn-danger"
              disabled={!activeDetail || !isRunning || busyAction}
              onClick={handleInterrupt}
            >
              <Square size={11} />
              {t.interrupt}
            </button>
          </div>

          {canSendMessage && (
            <div className="dock-row">
              <input
                className="dock-input"
                placeholder={t.hostPlaceholder}
                value={hostText}
                disabled={!activeDetail}
                onChange={(e) => setHostText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendToHost();
                  }
                }}
              />
              <button className="btn btn-secondary" disabled={!activeDetail} onClick={handleSendToHost}>
                <Send size={12} />
                {t.sendHost}
              </button>
            </div>
          )}
        </footer>
      </main>

      {/* Diff Modal */}
      {diffModal && (
        <div className="modal-backdrop" onClick={closeDiffModal}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-hdr">
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <span className="modal-title">{diffModal.path}</span>
                {diffModal.source && diffModal.source !== "none" ? (
                  <span className="ver-pill">
                    {diffModal.source === "turn"
                      ? `turn${diffModal.turnId ? `:${diffModal.turnId.slice(0, 8)}` : ""}`
                      : "git"}
                  </span>
                ) : diffModal.requestedTurnId ? (
                  <span className="ver-pill">{`turn:${diffModal.requestedTurnId.slice(0, 8)}`}</span>
                ) : null}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {diffModal.requestedTurnId && (
                  <button
                    className="icon-btn"
                    onClick={() => handleOpenDiff(diffModal.rawPath, { source: "git" })}
                  >
                    {t.workspaceDiff}
                  </button>
                )}
                <button className="icon-btn" onClick={closeDiffModal}>
                  <X size={13} />
                  {t.close}
                </button>
              </div>
            </div>
            <div className="diff-pre">
              {!diffModal.diff.trim() ? (
                <span style={{ color: "var(--fg-3)" }}>
                  {diffModal.requestedTurnId ? t.noTurnDiff : t.noDiff}
                </span>
              ) : (
                diffModal.diff.split(/\r?\n/).map((line, i) => {
                  const cls = line.startsWith("+") && !line.startsWith("+++")
                    ? "add"
                    : line.startsWith("-") && !line.startsWith("---")
                    ? "del"
                    : line.startsWith("@@")
                    ? "hunk"
                    : "";
                  return (
                    <div key={i} className={`diff-line ${cls}`}>
                      {line}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
