# Codex Collab v2.0 — Antigravity × Local Codex MCP & Monitor Panel

<p align="center">
  <img src="assets/logo.svg" alt="Codex Collab Logo" width="88" height="88" />
</p>

> **Antigravity 主控（自动跟随主界面当前所选模型，如 Neon / Carbon / Hydrogen 等）× 本地 OpenAI Codex 原生 `app-server` MCP + 侧边栏 `Codex Monitor` 实时监控面板。**

无需人工复制粘贴传话，无需苦等长任务黑盒结束——在 Antigravity 右侧辅助栏实时查看 Codex 每条命令耗时、思考摘要、文件变更 Diff、上下文与 7d/5h 剩余额度，并支持**中途实时纠偏（`steer`）**、**一键中断**、**一键回传 Antigravity 宿主**与 **Codex Desktop 双向同步**。

---

## v2.0 核心亮点

- **原生 `Codex Monitor` 侧边栏面板（MCP App `ui://`）**：
  - 支持从 Antigravity **左侧插件栏（Global）** 和 **右侧辅助栏 `+` 菜单（Aux Pane）** 一键打开，自动适配亮/暗主题，支持 **中/英切换**；
  - 左侧按项目分组、支持关键词搜索与「运行中」筛选的 Codex 线程树；
  - 顶部实时仪表盘：模型、推理档位、轮数、压缩次数、上下文体积、缓存命中率、**7d/5h 剩余额度徽标**、一键「**在 Codex 打开**」与「**跟随**」开关；
  - 中间实时时间线：可折叠命令卡片（绿色 `通过 0.3s` / 红色 `退出 -1`）、新建/修改/删除文件卡片（内置彩色 Unified **查看差异**弹窗 + 侧栏直接打开文件）、蓝色 **中途实时纠偏** 气泡；
  - 底部双操作栏：**直接插入实时纠偏 / 中断** + **一键回传 Antigravity 宿主对话**。
- **走 Codex 原生 `app-server` 协议 + 7 个 Model MCP 工具**：
  - `codex_open_monitor`、`codex_start_task`、`codex_wait_task`、`codex_steer_task`（中途纠偏）、`codex_interrupt_task`（即时中断）、`codex_review`、`codex_list_tasks`；
  - 线程自动语义化命名，与本机 **Codex Desktop 实时共享会话库**；
  - 完整保留 **`codex_runner.py`** 零依赖 CLI 通道作为离线/协议变更兜底。
- **全套实战工程护栏（完整继承自 v1.x）**：
  - **主控自适应**：不绑定也不覆盖 Antigravity 主界面所选模型；
  - **全栈真并行 + 科研数值红线**：前端与后端并行开发；科研计算严禁静默 `clip` / `nan_to_num` 掩盖 `NaN`/`Inf` 造假结果；
  - **反防御性编程 + 反客套审计 + 小修主控直改红线 + 2 次打回熔断 + 4 级有限自主放权**。

---

## 开箱即用安装指南

### 前置条件

1. 已安装 **Google Antigravity**；
2. 已安装并登录本地 **OpenAI Codex Desktop**（Windows 商店版自动动态识别最新版）或 **Codex CLI**；
3. 已安装 **Node.js 20+**（用于运行预打包的 `dist/server.mjs`，**无需手动 `npm install` 或编译**）；Python 3.10+ 仅用于可选 CLI 兜底脚本。

> **安全提示**：仅保持「Antigravity → Codex」单向调用，请勿在 Codex 内安装反向调用 Antigravity 的第三方插件。

### 一键克隆安装

**Windows (PowerShell):**
```powershell
git clone https://github.com/yluuucien/codex-collab.git "$env:USERPROFILE\.gemini\config\plugins\codex-collab"
```

**macOS / Linux:**
```bash
git clone https://github.com/yluuucien/codex-collab.git "$HOME/.gemini/config/plugins/codex-collab"
```

安装完成后，在 Antigravity 左侧 **Customizations → Plugins** 刷新列表（或重启一次窗口），即可在左侧栏或右侧辅助栏 `+` 菜单中打开 **Codex Monitor**。

---

## 从源码二次开发与构建

仓库同时提供完整源码（`mcp-server/` 与 `ui-app/`）以及预打包产物（`dist/server.mjs` 与 `dist/monitor.html`）：

```bash
# 构建 MCP Server -> dist/server.mjs
cd mcp-server && npm install && npm run typecheck && npm run build

# 构建 Codex Monitor 单文件前端 -> dist/monitor.html
cd ../ui-app && npm install && npm run typecheck && npm run build
```

---

## 目录结构

```text
codex-collab/
├── plugin.json                     # Antigravity 插件清单 (v2.0.0)
├── mcp_config.json                 # MCP Server 注册配置 (${PLUGIN_ROOT}/dist/server.mjs)
├── dist/                           # 预构建单文件产物（git clone 后开箱即用）
│   ├── server.mjs                  # Node.js MCP Server + Codex App-Server Bridge
│   └── monitor.html                # Codex Monitor 单文件 MCP App UI
├── mcp-server/                     # MCP Server TypeScript 源码与冒烟测试
├── ui-app/                         # Codex Monitor React + Vite Singlefile 源码
├── rules/AGENTS.md                 # 全局协作与调度规范（随插件开关自动启停）
├── skills/codex-collab/
│   ├── SKILL.md                    # MCP + CLI 双通道协作手册与派发模板
│   └── scripts/codex_runner.py     # 零依赖 CLI 兜底脚本与 Token 账本工具
├── assets/logo.svg
└── LICENSE                         # MIT
```

## License

[MIT](./LICENSE)
