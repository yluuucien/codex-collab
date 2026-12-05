import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

function collectUiInputFiles(uiRoot: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|css)$/.test(ent.name) && !/\.test\./.test(ent.name)) {
        files.push(full);
      }
    }
  };
  walk(path.join(uiRoot, "src"));
  for (const name of ["monitor.html", "vite.config.ts", "package.json", "package-lock.json", "tsconfig.json"]) {
    const full = path.join(uiRoot, name);
    if (fs.existsSync(full)) files.push(full);
  }
  return files
    .map((full) => path.relative(uiRoot, full).replace(/\\/g, "/"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function computeUiInputHash(uiRoot: string): string {
  const hash = crypto.createHash("sha256");
  for (const rel of collectUiInputFiles(uiRoot)) {
    const buf = fs.readFileSync(path.join(uiRoot, rel));
    hash.update(`${rel}\0${buf.length}\0`);
    hash.update(buf);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function embedInputHashPlugin(): Plugin {
  return {
    name: "codex-collab-embed-input-hash",
    transformIndexHtml(html) {
      const sha = computeUiInputHash(__dirname);
      return html.replace(
        "</head>",
        `  <meta name="codex-collab-input-sha256" content="${sha}" />\n  </head>`
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), embedInputHashPlugin(), viteSingleFile()],
  build: {
    outDir: path.resolve(__dirname, "../dist"),
    emptyOutDir: false,
    cssCodeSplit: false,
    assetsInlineLimit: 100000000,
    rollupOptions: {
      input: path.resolve(__dirname, "monitor.html"),
    },
  },
});
