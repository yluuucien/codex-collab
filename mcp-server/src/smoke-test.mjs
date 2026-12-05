import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const uri = "ui://codex-collab/monitor.html";
const mimeType = "text/html;profile=mcp-app";
const modelTools = ["codex_open_monitor", "codex_start_task", "codex_wait_task", "codex_steer_task",
  "codex_interrupt_task", "codex_review", "codex_list_tasks"];
const appTools = ["app_get_dashboard", "app_get_thread_detail", "app_get_file_diff", "app_steer_thread",
  "app_interrupt_thread", "app_open_in_codex", "app_thread_action"];

const options = process.argv.slice(2);
const serverPath = options.find((arg) => !arg.startsWith("--")) ??
  fileURLToPath(new URL("../../dist/server.mjs", import.meta.url));
const replay = options.includes("--replay");
if (options.includes("--handshake-only")) {
  assert.equal(replay, false, "--handshake-only requires the real CLI");
  const { bridge } = await import(pathToFileURL(serverPath).href);
  bridge.on("stderr", (message) => console.error(message));
  try {
    await bridge.ensureStarted();
    const { connected, userAgent, codexExe } = bridge.getStatus();
    assert.equal(connected, true);
    assert.ok(userAgent && codexExe);
    console.error(`PASS real CLI app-server initialize/initialized (${userAgent})`);
  } finally {
    bridge.close();
  }
} else {
  await checkMcp();
}

async function checkMcp() {
  const args = replay
    ? ["--import", new URL("replay-app-server.mjs", import.meta.url).href, serverPath, "--smoke-replay"]
    : [serverPath];
  console.error(replay ? "Using app-server replay fixture" : "Using real CLI app-server");
  const child = spawn(process.execPath, args, {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-12000); });
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  let nextId = 0;
  let pending;
  let failure;

  function fail(error) {
    failure ??= error;
    pending?.reject(error);
  }

  child.on("error", fail);
  child.stdin.on("error", fail);
  child.once("exit", (code, signal) => {
    if (pending) fail(new Error(`MCP server exited during a request (${code ?? signal}).`));
  });

  lines.on("line", (line) => {
    try {
      const message = JSON.parse(line);
      assert.equal(message.jsonrpc, "2.0");
      if (message.id === undefined) {
        assert.equal(typeof message.method, "string");
        return;
      }
      assert.equal(message.id, pending?.id, "Unexpected response ID");
      if (message.error) throw new Error(JSON.stringify(message.error));
      pending.resolve(message.result);
    } catch (error) {
      fail(error);
    }
  });

  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  async function request(method, params) {
    if (failure) throw failure;
    const id = ++nextId;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending = { id, resolve, reject };
        timer = setTimeout(() => reject(new Error(`MCP ${method} timed out.`)), 50000);
        send({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }

  async function callTool(name, args) {
    const response = await request("tools/call", { name, arguments: args });
    assert.equal(Boolean(response.isError), false, `${name}: ${response.content[0]?.text}`);
    return response.structuredContent;
  }

  function assertRateLimits({ rateLimits, rateLimitsError }) {
    assert.ok(rateLimitsError === null || (typeof rateLimitsError === "string" && rateLimitsError.length > 0));
    if (rateLimits === null) {
      assert.notEqual(rateLimitsError, null, "Missing quota snapshot or quota error");
      return 0;
    }
    assert.ok(rateLimits.updatedAtMs > 0, "Expected a timestamped account rate limit snapshot");
    const windows = [rateLimits.primary, rateLimits.secondary].filter(Boolean);
    for (const window of windows) assert.equal(typeof window.remainingPercent, "number");
    return windows.length;
  }

  try {
    const init = await request("initialize", {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codex-collab-smoke", version: "1.0.0" },
    });
    assert.equal(init.serverInfo.name, "codex-collab");
    send({ method: "notifications/initialized" });
    console.error(`PASS initialize (${init.protocolVersion})`);

    const { tools } = await request("tools/list", {});
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [...modelTools, ...appTools].sort());
    assert.deepEqual(byName.get("codex_open_monitor")._meta, {
      ui: { resourceUri: uri },
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "aux_pane", title: "Codex Collab" }, { type: "global", title: "Codex Collab" }],
      },
    });
    for (const name of appTools) assert.deepEqual(byName.get(name)._meta, { ui: { visibility: ["app"] } });
    assert.equal(byName.get("app_get_thread_detail").inputSchema.properties.generation.type, "string");
    assert.equal(byName.get("app_get_file_diff").inputSchema.properties.turn_id.type, "string");
    assert.equal(byName.get("codex_wait_task").inputSchema.properties.max_message_chars.maximum, 100000);
    assert.deepEqual(await callTool("codex_open_monitor", {}), { activeThreadId: null });
    console.error("PASS tools/list (14 tools, UI metadata, parameterless monitor entry)");

    const { resources } = await request("resources/list", {});
    const monitor = resources.find((resource) => resource.uri === uri);
    assert.equal(monitor?.mimeType, mimeType);
    assert.deepEqual(monitor._meta, { ui: { prefersBorder: false } });
    const { contents } = await request("resources/read", { uri });
    assert.equal(contents.length, 1);
    assert.equal(contents[0].uri, uri);
    assert.equal(contents[0].mimeType, mimeType);
    assert.deepEqual(contents[0]._meta, { ui: { prefersBorder: false } });
    assert.match(contents[0].text, /<html\b/i);
    assert.doesNotMatch(contents[0].text, /Codex (?:Monitor|Collab)\s*尚未构建/);
    assert.match(contents[0].text, /<script\b/i, "Expected a built monitor with executable JavaScript");
    console.error(`PASS resources/read (${mimeType})`);

    const dashboard = await callTool("app_get_dashboard", {});
    assert.equal(dashboard.bridge.connected, true);
    assert.ok(dashboard.bridge.userAgent);
    assert.ok(dashboard.bridge.codexExe);
    if (replay) assert.equal(dashboard.bridge.userAgent, "replay");
    else console.error(`PASS real CLI app-server initialize/initialized (${dashboard.bridge.userAgent})`);
    assert.ok(Array.isArray(dashboard.threads));
    assert.ok(dashboard.threads.every((thread) => typeof thread.id === "string" && thread.id.length > 0));
    assert.ok(dashboard.serverTimeMs > 0);
    const windowCount = assertRateLimits(dashboard);
    console.error(`PASS app_get_dashboard (${dashboard.threads.length} threads, ${windowCount} quota windows)`);

    const list = await callTool("codex_list_tasks", { limit: 5 });
    assert.ok(Array.isArray(list.threads) && list.threads.length <= 5);
    assert.ok(list.threads.every((thread) => typeof thread.thread_id === "string" && thread.thread_id.length > 0));
    assertRateLimits(list);
    console.error(`PASS codex_list_tasks (${list.threads.length} threads, rateLimitsError=${list.rateLimitsError === null ? "null" : "present"})`);

    if (list.threads.length) {
      const { thread_id } = list.threads.find((thread) => thread.status !== "running") ?? list.threads[0];
      const detail = await callTool("app_get_thread_detail", { thread_id });
      assert.equal(detail.thread.id, thread_id);
      assert.equal(detail.fullSync, true);
      assert.match(detail.generation, /^.+:\d+$/);
      assert.deepEqual(detail.retainedEventIds, detail.events.map((event) => event.id));
      assert.ok(Number.isInteger(detail.latestSeq) && detail.events.length <= 400);
      console.error(`PASS app_get_thread_detail (${detail.events.length} retained events, fullSync=true)`);
    }
  } catch (error) {
    fail(error);
  } finally {
    const killTimer = setTimeout(() => child.kill(), 8000);
    child.stdin.end();
    try {
      assert.deepEqual(await closed, [0, null], "Expected clean exit after stdin EOF");
    } catch (error) {
      fail(error);
    } finally {
      clearTimeout(killTimer);
      lines.close();
    }
  }

  if (failure) {
    if (stderr) console.error(stderr);
    throw failure;
  }
  console.error("PASS shutdown (stdin EOF, exit 0)");
}
