import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

function parseVersionTuple(text: string): number[] {
  const m = text.match(/OpenAI\.Codex_([0-9.]+)_/i);
  if (!m) return [0];
  return m[1].split(".").map((s) => {
    const n = Number.parseInt(s, 10);
    return Number.isFinite(n) ? n : 0;
  });
}

function compareVersionDesc(a: string, b: string): number {
  const va = parseVersionTuple(a);
  const vb = parseVersionTuple(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const da = va[i] ?? 0;
    const db = vb[i] ?? 0;
    if (da !== db) return db - da;
  }
  return 0;
}

function unavailable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "ENOTDIR";
}

function isDirectExecutable(candidate: string): boolean {
  const windows = process.platform === "win32";
  if (!candidate || (windows && path.extname(candidate).toLowerCase() !== ".exe")) return false;
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (!windows) fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch (error) {
    if (unavailable(error)) return false;
    throw error;
  }
}

function pathDirectories(): string[] {
  const searchPath = process.platform === "win32" ? process.env.Path ?? process.env.PATH : process.env.PATH;
  return (searchPath ?? "").split(path.delimiter).filter(Boolean)
    .map((directory) => directory.replace(/^"|"$/g, ""));
}

function findWindowsNpmCodex(directories: string[]): string[] {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const target = `${arch === "arm64" ? "aarch64" : "x86_64"}-pc-windows-msvc`;
  const prefixes = [process.env.npm_config_prefix, process.env.APPDATA && path.join(process.env.APPDATA, "npm"),
    ...directories];
  return prefixes.filter((prefix): prefix is string => Boolean(prefix)).flatMap((prefix) =>
    [`codex-win32-${arch}`, "codex"].flatMap((pkg) => ["bin", "codex"].map((layout) =>
      path.join(prefix, "node_modules", "@openai", pkg, "vendor", target, layout, "codex.exe"))));
}

function findWindowsStoreCodex(): string[] {
  if (process.platform !== "win32") return [];
  const installs: string[] = [];
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending).InstallLocation"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 6000, windowsHide: true },
    );
    installs.push(...out.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean));
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { status?: number | null };
    if (!unavailable(error) && failure.code !== "ETIMEDOUT" && typeof failure.status !== "number") throw error;
  }
  const winApps = "C:\\Program Files\\WindowsApps";
  try {
    const entries = fs.readdirSync(winApps).filter((entry) => /^OpenAI\.Codex_/i.test(entry));
    installs.push(...entries.map((entry) => path.join(winApps, entry)));
  } catch (error) {
    if (!unavailable(error)) throw error;
  }
  return installs.sort(compareVersionDesc).map((directory) => path.join(directory, "app", "resources", "codex.exe"));
}

function configuredCodexPath(): string | undefined {
  try {
    const config = fs.readFileSync(path.join(os.homedir(), ".codex", "config.toml"), "utf8");
    return config.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+codex(?:\.exe)?)['"]/i)?.[1];
  } catch (error) {
    if (!unavailable(error)) throw error;
  }
}

export function findCodexCandidates(): string[] {
  const directories = pathDirectories();
  const windows = process.platform === "win32";
  const entries = [process.env.CODEX_EXE, process.env.CODEX_CLI_PATH,
    ...directories.map((directory) => path.join(directory, windows ? "codex.exe" : "codex")),
    ...(windows ? [...findWindowsNpmCodex(directories), ...findWindowsStoreCodex()] : []),
    configuredCodexPath()];
  const candidates = new Map<string, string>();
  for (const entry of entries) {
    if (!entry) continue;
    const candidate = path.resolve(entry);
    const key = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    if (!candidates.has(key) && isDirectExecutable(candidate)) candidates.set(key, candidate);
  }
  return [...candidates.values()];
}

export function findCodexExe(): string {
  const [exe] = findCodexCandidates();
  if (exe) return exe;
  throw new Error(
    "Could not locate OpenAI Codex CLI. Install Codex Desktop or Codex CLI on PATH, or set CODEX_EXE or CODEX_CLI_PATH."
  );
}

export function buildChildEnv(codexExe: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const codexDir = path.dirname(path.resolve(codexExe));
  const pathKey = process.platform === "win32" ? "Path" : "PATH";
  const currentPath = env.PATH ?? env.Path ?? "";
  const parts = currentPath.split(path.delimiter).filter(Boolean);
  const exists = parts.some((p) => p.toLowerCase() === codexDir.toLowerCase());
  if (!exists) {
    const nextPath = [codexDir, ...parts].join(path.delimiter);
    env.PATH = nextPath;
    if (process.platform === "win32") env[pathKey] = nextPath;
  }
  env.PYTHONUTF8 ??= "1";
  env.PYTHONIOENCODING ??= "utf-8";
  return env;
}

const execFileAsync = promisify(execFile);
const gitStatuses = new Map<string, Promise<string[] | null>>();

export function getGitStatusShort(cwd: string): Promise<string[] | null> {
  const directory = path.resolve(cwd);
  const key = process.platform === "win32" ? directory.toLowerCase() : directory;
  const pending = gitStatuses.get(key);
  if (pending) return pending;

  const status = execFileAsync("git", ["-c", "core.quotepath=false", "status", "--short"], {
    cwd: directory, timeout: 8000, windowsHide: true,
  }).then(({ stdout }) => stdout.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean))
    .catch((error: Error & { code?: number | string; stderr?: string }) => {
      if (error.code === "ENOENT" ||
        (error.code === 128 && /^fatal: (not a git repository|this operation must be run in a work tree)/.test(error.stderr ?? ""))) {
        return null;
      }
      throw error;
    }).finally(() => gitStatuses.delete(key));
  gitStatuses.set(key, status);
  return status;
}

export function openInCodexDesktop(cwd?: string): { ok: boolean; message: string } {
  try {
    const exe = findCodexExe();
    const env = buildChildEnv(exe);
    const args = ["app"];
    if (cwd && fs.existsSync(cwd)) args.push(cwd);
    execFileSync(exe, args, {
      env,
      stdio: "ignore",
      timeout: 8000,
    });
    return { ok: true, message: "Launched Codex Desktop." };
  } catch (err) {
    // Fallback on Windows: launch Store app URI or explorer
    if (process.platform === "win32") {
      try {
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "Start-Process 'shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App'",
          ],
          { stdio: "ignore", timeout: 5000 }
        );
        return { ok: true, message: "Opened Codex Desktop via Windows AppsFolder." };
      } catch {
        // ignore
      }
    }
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
