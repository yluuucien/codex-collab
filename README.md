# Codex Collab — Antigravity × Local Codex CLI Multi-Model Plugin

<p align="center">
  <img src="assets/logo.svg" alt="Codex Collab Logo" width="88" height="88" />
</p>

> **Antigravity 主控（自动跟随主界面当前所选模型，如 Neon / Carbon / Hydrogen 等）× 本地 OpenAI Codex CLI（`gpt-6.2-astra` / `gpt-6.2-sol`）全方位多场景协作插件。**

通过官方本地 `codex` CLI，将 **Antigravity** 的主控统筹/前端/多模态能力与 **Codex Astra（深度架构与数理审计）/ Sol（后端与数值仿真编码）** 无缝结合，无需人工复制粘贴传话，且保持「Antigravity 单向调用 Codex」的安全架构。

---

## 核心特性

- **主控自适应**：插件不绑定也不覆盖 Antigravity 主界面模型，你在界面切到任意模型（Neon、Carbon、Hydrogen、Flash 等）均可无缝接管。
- **全方位多场景分工**：
  - **软件 / 全栈开发**：Antigravity 主控负责前端 UI/UX 与共享 API 契约，后台派 Sol **真并行**实现后端，完成后独立 `git diff` 验收 + 交付前自动 `review`。
  - **科研与工程计算**：Antigravity 负责文献阅读（可联动 MinerU 读 PDF/PPT）、图表可视化与论文润色；Astra 负责数理推导验算与顶会 Reviewer 2 视角无客套挑刺；Sol 负责 Python / C++ / MATLAB 算法内核与仿真脚本实现。
  - **轻量任务零浪费**：问答、小改与已定位行号的单点小修（≤ 20–30 行）由主控直改，严禁杀鸡用牛刀去 `resume` Codex。
- **反防御性编程 + 防偷懒护栏**：
  - 后端红线：只在系统边界校验，禁止无意义 `try/catch` 吞错、假数据 fallback 与死代码兼容层；
  - 科研数值生死线：严禁静默 `clip`、`nan_to_num` 或加隐蔽 `eps` 掩盖 `NaN`/`Inf`/奇异矩阵/不收敛，异常必须 fail-fast；
  - 审计反客套：Astra 跳过夸赞与空话，只报 P0/P1 可定位硬伤，无硬伤直接回 `LGTM`。
- **工程级稳定封装（Windows / macOS / Linux）**：
  - 自动定位 `CODEX_CLI_PATH`、`PATH` 或 Windows 微软商店最新版 `codex.exe`（并自动注入自带 `rg.exe`）；
  - 默认无头精简模式（`--ignore-user-config`），剥离桌面端无关插件与 MCP，实测减少约 20%+ 输入 Token、提速且无桌面弹窗；
  - 全程文件型 I/O（零 OS 管道句柄死锁风险）+ UTF-8 BOM 自动剥离 + 中文/空格路径兼容；
  - **超时无损恢复**：即使长任务超时，仍解析并保留 `session_id`、已完成步数、改动清单与最后进展，支持一键 `resume` 续尾；
  - **2 次打回熔断 + 分级有限自主放权**：最多连续打回 2 次即升级 Astra 诊断或主控接管，严禁死循环烧额度；运行期账本与日志独立存放在 `~/.gemini/state/codex-collab/`（不污染插件目录）。

---

## 默认角色预设

| 角色 | 默认模型 | 推理档位 | 沙箱权限 | 典型用途 |
| :--- | :--- | :--- | :--- | :--- |
| `plan` | `gpt-6.2-astra` | `high` | `read-only` | 后端架构、科研方法论拆解与方案设计 |
| `audit` | `gpt-6.2-astra` | `high` | `read-only` | 方案/代码/数学推导审计、模拟 Reviewer 2 挑刺 |
| `exec` | `gpt-6.2-sol` | `medium` | `workspace-write` | 多文件后端、算法内核、仿真与测试编码实现 |
| `review` | `gpt-6.2-sol` | `high` | `read-only` | 交付前对 Git Diff / Commit 做独立审查（默认 `--ephemeral` 不占桌面端侧边栏） |

> 默认 `service_tier="default"` 省额度；所有参数均支持在对话中口头指定单次覆盖（如「叫 Astra xhigh 审一下」「加 `--fast`」「别调 Codex 自己改」）。

---

## 安装指南

### 前置条件

1. 已安装 **Google Antigravity**；
2. 已安装并登录本地 **OpenAI Codex Desktop**（Windows 商店版自动识别）或 **Codex CLI**（`codex` 在 `PATH` 中，或配置环境变量 `CODEX_CLI_PATH`）；
3. 已安装 **Python 3.10+**（`python` 或 `python3`）。

> **安全提示**：请仅保持「Antigravity → Codex」单向调用，不要在 Codex 内安装反向调用 Antigravity 的第三方插件，以免触发账号风控。

### 一键克隆安装

将本仓库克隆到 Antigravity 全局插件目录 `~/.gemini/config/plugins/codex-collab` 即可自动识别生效：

**Windows (PowerShell):**
```powershell
git clone https://github.com/yluuucien/codex-collab.git "$env:USERPROFILE\.gemini\config\plugins\codex-collab"
```

**macOS / Linux:**
```bash
git clone https://github.com/yluuucien/codex-collab.git "$HOME/.gemini/config/plugins/codex-collab"
```

安装完成后，在 Antigravity 左侧 **Customizations → Plugins** 刷新列表（或重启一次窗口），即可看到 **Codex Collab** 插件，支持一键热开关与卸载。

---

## 环境自检与常用命令

验证 `codex` CLI、`rg` 和预设配置是否就绪：

```powershell
# Windows (PowerShell)
python "$env:USERPROFILE\.gemini\config\plugins\codex-collab\skills\codex-collab\scripts\codex_runner.py" doctor

# 查看按会话去重后的真实 Token 统计（区分新增输入与缓存命中）
python "$env:USERPROFILE\.gemini\config\plugins\codex-collab\skills\codex-collab\scripts\codex_runner.py" stats --days 7

# 查看历史会话（支持按项目目录过滤）
python "$env:USERPROFILE\.gemini\config\plugins\codex-collab\skills\codex-collab\scripts\codex_runner.py" sessions --limit 15
```

macOS / Linux 将上述路径前缀换为 `python3 "$HOME/.gemini/config/plugins/codex-collab/..."` 即可。

---

## 日常使用示例

安装后无需手动敲命令，在 Antigravity 新对话里直接自然语言提出需求即可：

- **全栈并行**：「做一个带用户登录和列表筛选的后台页面，先落盘 API 契约，你写前端、后端派 Sol 并行实现并验收」
- **科研审计**：「用 MinerU 读完这篇 PDF 后，叫 Astra xhigh 验算第 3 节公式推导和收敛条件，只报 P0/P1 硬伤」
- **交付审查**：「用 Codex review 扫一下当前未提交改动」
- **查看账单**：「帮我查一下最近 7 天 Codex 用了多少 token」

---

## 目录结构

```text
codex-collab/
├── plugin.json                                   # Antigravity 插件清单
├── assets/logo.svg                               # 插件图标
├── rules/AGENTS.md                               # 全局协作与调度规范（随插件开关自动启停）
├── skills/codex-collab/
│   ├── SKILL.md                                  # 协作手册与反防御性/反客套派发模板
│   └── scripts/codex_runner.py                   # 跨平台无头 Codex CLI 封装器
├── LICENSE                                       # MIT License
└── README.md
```

## License

[MIT](./LICENSE)
