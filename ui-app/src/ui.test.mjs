import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(__dirname, "..");
const repoDir = path.resolve(uiDir, "..");
const requireFromServer = createRequire(path.join(repoDir, "mcp-server", "package.json"));
const requireFromUi = createRequire(path.join(uiDir, "package.json"));
const esbuild = requireFromServer("esbuild");
const React = requireFromUi("react");
const { renderToStaticMarkup } = requireFromUi("react-dom/server");

async function loadTsxModule(entryPath) {
  const cacheRoot = path.join(uiDir, "node_modules", ".cache");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const outDir = fs.mkdtempSync(path.join(cacheRoot, "ui-test-"));
  const outFile = path.join(outDir, "mod.mjs");
  try {
    await esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: outFile,
      jsx: "automatic",
      external: ["react", "react-dom", "react-dom/*", "lucide-react", "@modelcontextprotocol/ext-apps", "zod"],
    });
    return await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

test("P0-1 MarkdownText handles 4-backtick fences, spaced fence info, and empty headings without stalling", async () => {
  const { MarkdownText } = await loadTsxModule(path.join(__dirname, "MarkdownText.tsx"));

  const nastyCases = [
    "````markdown\n```ts\nconst a = 1;\n```\n````\n\nAfter four backticks",
    "```ts title=\"demo.ts\" linenos\nconsole.log('ok');\n```",
    "~~~bash extra info\necho hi\n~~~",
    "#   \n## \n###\t\nPlain after empty headings",
    "```ts `backtick-in-info`\nnot a fence",
    "```unclosed\nstill terminates at EOF",
  ];

  const started = Date.now();
  for (const sample of nastyCases) {
    const html = renderToStaticMarkup(React.createElement(MarkdownText, { text: sample }));
    assert.ok(html.includes("md-body"), `expected md-body wrapper for sample: ${sample}`);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `MarkdownText took too long (${elapsed}ms)`);

  // Verify nested 3-backtick code inside 4-backtick fence stays inside <code>
  const fourFenceHtml = renderToStaticMarkup(React.createElement(MarkdownText, { text: nastyCases[0] }));
  assert.ok(fourFenceHtml.includes("md-pre-lang\">markdown</div>"));
  assert.ok(fourFenceHtml.includes("const a = 1;"));
  assert.ok(fourFenceHtml.includes("After four backticks"));

  // Verify safe vs unsafe link handling
  const linkHtml = renderToStaticMarkup(
    React.createElement(MarkdownText, {
      text: "[safe](https://example.com) and [bad](javascript:alert(1))",
    })
  );
  assert.ok(linkHtml.includes('href="https://example.com"'));
  assert.ok(!linkHtml.includes("javascript:alert(1)\"") && !linkHtml.includes("<a[^>]*javascript:"));
});

test("P1-7 App renders cleanly via SSR and decouples language toggle from thread reset", async () => {
  const { default: App } = await loadTsxModule(path.join(__dirname, "App.tsx"));
  const html = renderToStaticMarkup(React.createElement(App));
  assert.ok(html.includes("Codex Collab"));
  assert.ok(html.includes("sidebar"));

  // Static invariant checks:
  // 1. P1-7: callTool does not depend on [lang], and thread state reset effect depends only on [selectedId]
  const src = fs.readFileSync(path.join(__dirname, "App.tsx"), "utf8");
  assert.match(src, /const callTool = useCallback[\s\S]*?\}, \[\]\);/);
  assert.match(src, /setSteerText\(""\);[\s\S]*?setHostText\(""\);[\s\S]*?\}, \[selectedId\]\);/);
  // 2. R2-P0-2: Workspace Diff triggers explicitly pass source: "git"
  assert.match(src, /handleOpenDiff\(undefined, \{ source: "git" \}\)/);
  assert.match(src, /handleOpenDiff\(diffModal\.rawPath, \{ source: "git" \}\)/);
  // 3. R2-P1-5: closeDiffModal bumps diffReqSeqRef before clearing modal
  assert.match(src, /const closeDiffModal = useCallback\(\(\) => \{\s*diffReqSeqRef\.current \+= 1;\s*setDiffModal\(null\);/);
});
