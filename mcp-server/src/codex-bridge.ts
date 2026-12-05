import { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import { buildChildEnv, findCodexCandidates } from "./codex-locator.js";

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface JsonRpcNotification {
  method: string;
  params: Record<string, unknown>;
}

export interface BridgeStatus {
  connected: boolean;
  codexExe: string | null;
  userAgent: string | null;
  lastError: string | null;
}

export class BridgeConnectionError extends Error {}

export class CodexAppServerBridge extends EventEmitter {
  private proc: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private startPromise: Promise<void> | null = null;
  private codexExe: string | null = null;
  private userAgent: string | null = null;
  private lastError: string | null = null;
  private closedByHost = false;

  public getStatus(): BridgeStatus {
    return {
      connected: this.proc !== null && this.proc.exitCode === null && this.userAgent !== null,
      codexExe: this.codexExe,
      userAgent: this.userAgent,
      lastError: this.lastError,
    };
  }

  public async ensureStarted(): Promise<void> {
    if (this.closedByHost) throw new Error("Bridge closed");
    if (this.proc && this.proc.exitCode === null && this.userAgent) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.spawnAndInitialize().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async spawnAndInitialize(): Promise<void> {
    const discovered = findCodexCandidates();
    const candidates = new Set(this.codexExe ? [this.codexExe, ...discovered] : discovered);
    const failures: string[] = [];
    for (const exe of candidates) {
      if (this.closedByHost) throw new Error("Bridge closed");
      try {
        await this.startCandidate(exe);
      } catch (error) {
        this.stopChild();
        failures.push(`${exe}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      this.codexExe = exe;
      this.lastError = null;
      this.emit("connected", this.userAgent);
      return;
    }
    if (this.closedByHost) throw new Error("Bridge closed");
    this.lastError = failures.length
      ? `Could not start Codex app-server:\n${failures.join("\n")}`
      : "Could not locate OpenAI Codex CLI. Install Codex Desktop or Codex CLI on PATH, or set CODEX_EXE or CODEX_CLI_PATH.";
    throw new BridgeConnectionError(this.lastError);
  }

  private async startCandidate(exe: string): Promise<void> {
    const env = buildChildEnv(exe);

    const args = [
      "app-server",
      "--stdio",
      "-c",
      "mcp_servers.node_repl.enabled=false",
    ];
    if (process.platform === "win32") {
      args.push("-c", 'windows.sandbox="unelevated"');
    }

    const child = spawn(exe, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = child;

    if (!child.stdout || !child.stdin) {
      throw new Error("Failed to open stdio pipes for codex app-server.");
    }

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        this.emit("stderr", text);
      }
    });

    child.once("close", (code, signal) => {
      if (this.proc !== child) return;
      const msg = `codex app-server exited (code=${code}, signal=${signal})`;
      const connected = this.userAgent !== null;
      this.lastError = msg;
      this.rejectAllPending(new BridgeConnectionError(msg));
      this.proc = null;
      this.userAgent = null;
      this.rl?.close();
      this.rl = null;
      if (connected) this.emit("disconnected", msg);
    });

    const onError = (err: Error) => {
      if (this.proc !== child) return;
      this.lastError = err.message;
      this.rejectAllPending(new BridgeConnectionError(err.message, { cause: err }));
    };
    child.on("error", onError);
    child.stdin.on("error", onError);

    this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => this.handleLine(line));

    const initRes = (await this.rawRequest(
      "initialize",
      {
        clientInfo: { name: "codex-collab", version: "2.0.0" },
        capabilities: { experimentalApi: true },
      },
      25000,
    )) as { userAgent?: string } | null;
    if (typeof initRes?.userAgent !== "string" || !initRes.userAgent) throw new Error("Invalid app-server initialize response");
    this.rawNotify("initialized");
    this.userAgent = initRes.userAgent;
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }

  private handleLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    const hasMethod = typeof msg.method === "string";

    // Response to our request
    if (hasId && !hasMethod) {
      const numId = Number(msg.id);
      const pending = this.pending.get(numId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(numId);
      if (msg.error) {
        const errObj = msg.error as { code?: number; message?: string };
        pending.reject(
          new Error(`RPC ${pending.method} failed (${errObj.code ?? -1}): ${errObj.message ?? "unknown error"}`)
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server -> Client Request (e.g., approval prompts)
    if (hasId && hasMethod) {
      this.handleServerRequest(msg.id as number | string, msg.method as string);
      return;
    }

    // Server Notification
    if (hasMethod) {
      const notif: JsonRpcNotification = {
        method: msg.method as string,
        params: (msg.params ?? {}) as Record<string, unknown>,
      };
      try {
        if (typeof notif.params !== "object" || Array.isArray(notif.params)) {
          throw new TypeError("Expected notification params to be an object");
        }
        this.emit("notification", notif);
      } catch (error) {
        this.emit("stderr", `Codex notification ${notif.method}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private handleServerRequest(id: number | string, method: string): void {
    let result: Record<string, unknown>;
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        result = { decision: "decline" };
        break;
      case "execCommandApproval":
      case "applyPatchApproval":
        result = { decision: { denied: { rejection: "declined by non-interactive MCP bridge" } } };
        break;
      case "item/tool/requestUserInput":
        result = { answers: {} };
        break;
      case "item/permissions/requestApproval":
        result = { permissions: {}, scope: "turn" };
        break;
      case "mcpServer/elicitation/request":
        result = { action: "decline", content: null, _meta: null };
        break;
      default:
        this.sendRaw({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
        return;
    }
    this.sendRaw({ jsonrpc: "2.0", id, result });
  }

  private sendRaw(payload: unknown): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) {
      throw new Error("codex app-server stdin is not writable.");
    }
    this.proc.stdin.write(JSON.stringify(payload) + "\n", "utf8");
  }

  private rawNotify(method: string, params?: Record<string, unknown>): void {
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    this.sendRaw(payload);
  }

  private rawRequest(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 30000
  ): Promise<unknown> {
    const id = this.nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.sendRaw(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 30000
  ): Promise<T> {
    await this.ensureStarted();
    return (await this.rawRequest(method, params, timeoutMs)) as T;
  }

  private stopChild(): void {
    const child = this.proc;
    this.proc = null;
    this.userAgent = null;
    this.rl?.close();
    this.rl = null;
    if (child && child.exitCode === null) child.kill();
  }

  public close(): void {
    this.closedByHost = true;
    this.rejectAllPending(new Error("Bridge closed"));
    this.stopChild();
  }
}
