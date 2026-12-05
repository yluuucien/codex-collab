import { pathToFileURL } from "node:url";

export function installReplay(bridge) {
  const message = (id, text) => ({ id, type: "agentMessage", phase: "final_answer", text });
  const history = {
    id: "history", name: "History", cwd: "", preview: "", ephemeral: false, status: { type: "notLoaded" },
    createdAt: 1, updatedAt: 2, turns: [{ id: "historical-turn", status: "completed",
      items: [message("final", "a".repeat(30000))] }],
  };
  const external = { ...history, id: "external", status: { type: "active" },
    turns: [{ id: "external-turn", status: "inProgress", items: [] }] };
  const fresh = { ...history, id: "fresh", status: { type: "idle" }, ephemeral: true, turns: [] };
  let quotaRead = false;
  let current = history;
  const notify = (method, params) => bridge.emit("notification", { method, params });
  const diff = "diff --git a/example.txt b/example.txt\n--- a/example.txt\n+++ b/example.txt\n-old\n+new";

  bridge.request = async (method, params) => {
    let result;
    switch (method) {
      case "initialize":
        result = { userAgent: "replay" };
        break;
      case "thread/list":
        result = { data: [external, current].slice(0, params.limit).map((thread) => ({ ...thread, turns: [] })) };
        break;
      case "account/rateLimits/read":
        if (quotaRead) throw new Error("test quota failure");
        quotaRead = true;
        result = { rateLimits: { primary: { usedPercent: 42 }, planType: "test" } };
        break;
      case "thread/read":
        result = { thread: params.threadId === external.id ? external : current };
        break;
      case "thread/start":
        result = { thread: fresh };
        break;
      case "turn/start":
        notify("turn/started", { threadId: "fresh", turn: { id: "first-turn" } });
        notify("turn/diff/updated", { threadId: "fresh", turnId: "first-turn", diff });
        result = { turn: { id: "first-turn" } };
        break;
      case "thread/archive":
        if (params.threadId !== fresh.id) throw new Error("Unexpected archived thread");
        notify("thread/archived", { threadId: params.threadId });
        result = {};
        break;
      case "turn/steer":
        if (params.expectedTurnId !== "external-turn") throw new Error("Unexpected steer turn");
        current = { ...history, updatedAt: 3,
          turns: [...history.turns, { id: "second-turn", status: "completed", items: [message("second", "new")] }] };
        result = { turnId: params.expectedTurnId };
        break;
      case "review/start":
        if (params.target.type !== "baseBranch" || params.target.branch !== "main") throw new Error("Unexpected review target");
        notify("turn/started", { threadId: "fresh", turn: { id: "review-turn" } });
        notify("item/completed", { threadId: "fresh", turnId: "review-turn",
          item: { id: "review-text", type: "exitedReviewMode", review: "review result" } });
        notify("turn/completed", { threadId: "fresh", turn: { id: "review-turn", status: "completed" } });
        result = { turn: { id: "review-turn" } };
        break;
      default:
        throw new Error(`Unexpected fixture request: ${method}`);
    }
    return result;
  };
}

if (process.argv[2] === "--smoke-replay") {
  const { bridge } = await import(pathToFileURL(process.argv[1]).href);
  installReplay(bridge);
  bridge.getStatus = () => ({ connected: true, userAgent: "replay", codexExe: process.execPath, lastError: null });
}
