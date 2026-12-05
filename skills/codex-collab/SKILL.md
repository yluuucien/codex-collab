---
name: codex-collab
description: >-
  Invoke local OpenAI Codex (GPT-6.2-Astra / GPT-6.2-Sol) from Antigravity
  via native app-server MCP + live Codex Monitor UI panel (start/wait/steer/interrupt/review)
  with CLI runner fallback across full-stack development and scientific research.
  Includes anti-defensive/anti-laziness templates, circuit breaker, and tiered
  sandbox escalation. Use whenever delegating to Codex, Astra, or Sol.
---

# Antigravity Orchestrator → Codex Universal Collaboration Skill (v2.0)

> **Orchestrator Model**: Automatically follows whichever model the user selects in the Antigravity UI (Neon, Carbon, Hydrogen, Flash, etc.). Never pins or overrides the UI model.

## Primary Channel: Native `app-server` MCP + `Codex Monitor` UI

Prefer the bundled MCP server (`codex-collab_codex_monitor`) for **all** Codex collaboration—it gives real-time streaming telemetry in the right-side **Codex Monitor** pane, mid-turn `steer` injection, instant `interrupt`, 7d/5h quota visibility, and live sync with Codex Desktop.

### MCP Model Tools

| Tool | Purpose | Key Args |
| :--- | :--- | :--- |
| `codex_open_monitor` | Open/focus the **Codex Monitor** side pane (also registered in left sidebar & `+` menu) | `thread_id?` |
| `codex_start_task` | Start a new named thread (or continue `thread_id`) asynchronously | `role` (`plan`/`audit`/`exec`), `prompt`, `cwd`, `title?`, `thread_id?`, `model?`, `effort?`, `sandbox?`, `fast?`, `add_dirs?`, `images?` |
| `codex_wait_task` | Wait up to `wait_seconds` (default 120, max 300) for completion or return live snapshot | `thread_id`, `wait_seconds?` |
| `codex_steer_task` | **Mid-turn steer**: inject updated instructions directly into a running turn without killing it | `thread_id`, `instruction`, `images?` |
| `codex_interrupt_task` | Immediately interrupt a running turn while preserving completed progress | `thread_id` |
| `codex_review` | Run ephemeral read-only native code review (`uncommitted`, `base`, `commit`, or `prompt`) | `cwd`, `base?`, `commit?`, `prompt?`, `model?`, `effort?`, `wait_seconds?` |
| `codex_list_tasks` | List recent Codex threads + live 5h/7d rate limits | `cwd?`, `limit?` |

### Typical MCP Workflow

1. **Launch + Monitor**: Call `codex_start_task` with a concise semantic `title` (e.g. `PRL Strip Derivation (Astra 6.2 High)` or `Backend Auth API (Sol)`). Optionally call `codex_open_monitor(thread_id=...)` to focus the live timeline panel.
2. **Parallel or Segmented Wait**:
   - **Full-stack parallel**: After `codex_start_task(role="exec", ...)` returns immediately with `thread_id`, **do NOT call `codex_wait_task` yet**—implement the frontend in parallel first, then call `codex_wait_task(thread_id, wait_seconds=180)` to collect results and inspect diffs!
   - **Blocking planning / audit**: Call `codex_wait_task(thread_id, wait_seconds=120)`. If still `running` after 120s, review the live `recent_commands` and `last_message` snapshot, either keep waiting or call `codex_steer_task` if Codex is drifting off track!
3. **Mid-Turn Steer (User Relay from Monitor)**: When the user sends a message from Codex Monitor (`[关于 Codex 线程 <title> (<shortId>)] ...`), match `<shortId>` to the running `thread_id` and call `codex_steer_task` immediately, then `codex_wait_task`.

## Role Presets (Balanced Default)

| Role | Default Model | Effort | Sandbox | Typical Use |
| :--- | :--- | :--- | :--- | :--- |
| `plan` | `gpt-6.2-astra` | `high` | `read-only` | Architecture / research methodology design & task breakdown |
| `audit` | `gpt-6.2-astra` | `high` | `read-only` | P0/P1 plan, code, math/formula, or Reviewer-2 methodology audit |
| `exec` | `gpt-6.2-sol` | `medium` | `workspace-write` | Backend / algorithm / simulation coding inside workspace |
| `review` | `gpt-6.2-sol` | `high` | `read-only` | Pre-delivery Git diff / commit code review |

## Fallback Channel: Zero-Dependency CLI Wrapper (`codex_runner.py`)

If the MCP server is unavailable, disabled, or an experimental `app-server` protocol update fails, fall back seamlessly to [codex_runner.py](./scripts/codex_runner.py):
- **Windows (PowerShell)**: `python "$env:USERPROFILE\.gemini\config\plugins\codex-collab\skills\codex-collab\scripts\codex_runner.py" <doctor|run|resume|review|sessions|stats>`
- **macOS / Linux**: `python3 "$HOME/.gemini/config/plugins/codex-collab/skills/codex-collab/scripts/codex_runner.py" <doctor|run|resume|review|sessions|stats>`

## Dispatch Templates (Mandatory for `exec` & `audit`)

### Template A: Anti-Defensive & Anti-Laziness `exec` Brief (Backend & Research)

```markdown
# 任务目标
<一句话说清要实现的后端/算法/仿真能力与最终可运行状态>

# 严格契约、范围与目标文件
- 允许修改范围：<精确列出允许新建/修改的目录或文件；明确禁止修改范围（如前端目录）>
- 契约 / 数学定义：<引用共享契约文件路径，或精确写出字段名、类型、公式定义、单位与超参数>
- 现有约定：<遵循的框架、语言版本、依赖与代码风格>

# 工程约束（反防御性编程 + 反偷懒）
1. **边界校验，内部信任**：只在外部边界（API 入参、外部文件/数据加载）做必要校验；内部模块严信类型与不变量，禁止堆砌无意义判空、`getattr` 兜底或重复校验。
2. **Fail-Fast，严禁吞错与静默兜底**：禁止宽泛 `try/except` 吞异常、返回空值/假数据或写无人要求的 fallback；未知错误直接抛出保留完整根因。
3. **科研与数值红线（如涉及计算/实验）**：严禁对 `NaN`/`Inf`/除零/矩阵奇异/维度不匹配/不收敛做静默 `clip`、`nan_to_num`、加隐蔽 `eps` 掩盖或回退至模拟/假数据；严禁擅自更改物理假设、数学公式或实验超参数——异常必须立刻报错暴露。
4. **不留死代码与冗余抽象**：直接按目标实现，禁止保留废弃分支、无用兼容层或多余 wrapper/adapter。
5. **完整交付，严禁偷懒**：一次性完整落地，禁止 `TODO`/stub/`pass`/未接线函数；若遇真实阻塞直接说明原因，不得假装完成。

# 验收标准
- 必须实跑的验证命令：<如 pytest / go test / 数值边界验证脚本>
- 返回要求：列出改动文件清单、核心变更点、实际运行的命令与真实输出摘要。
```

### Template B: Anti-Fluff `audit` Brief (Architecture / Math / Reviewer-2)

```markdown
# 审计对象与目标
<说明要审计的方案文件、代码路径、数学推导或论文段落>

# 审计视角
<选择：后端架构与并发安全 / 数学公式与数值稳定性 / 顶会 Reviewer-2 方法论与实验严谨性>

# 输出约束（反客套、只报硬伤）
1. **禁止客套与泛泛而谈**：跳过“总体不错”“建议完善日志监控/异常处理”等空话，直奔具体缺陷。
2. **严格分级**：
   - **P0（必须修复）**：逻辑/公式推导错误、并发竞态、数据损坏、实验数据泄露、契约冲突、不可收敛/数值炸裂。
   - **P1（强烈建议）**：明显边界遗漏、对照基线不公、性能瓶颈、可维护性硬伤。
3. **证据定位**：每条问题必须给出精确位置（文件路径/行号/公式编号/步骤名）、复现或失效机理、以及最小化修改方案。
4. **收敛退出**：若未发现真实的 P0/P1 硬伤，直接回复 `LGTM`，不要为了凑字数强行挑刺。
```

### Template C: Universal Shared Handoff Doc (`<cwd>/.codex-collab/handoff.md`)

Use **ONLY** for complex multi-turn collaboration—**skip for single-turn or small tasks** (where a direct prompt is faster and avoids shell read overhead).

**Trigger (create when ANY holds)**:
1. Parallel cross-boundary work sharing a strict contract (API/schema/types, mathematical definitions/units/hyperparameters, or disjoint file ownership).
2. Multi-round audit/fix cycles (≥ 4–5 issues needing itemized `OPEN → FIXED → VERIFIED` sign-off across threads).
3. Cross-thread handoff, interrupt recovery, or heavy host-side logs/test outputs that Codex cannot reproduce inside a restricted sandbox (e.g., Windows `spawn EPERM` or desktop COM/GUI runs).

**Lifecycle & Zero-Pollution Rules (Git, Worktree & Non-Git)**:
- **Location**: `<cwd>/.codex-collab/handoff.md` (inside `cwd`, readable in both `read-only` and `workspace-write` sandboxes with no extra `add_dirs`).
- **Git exclusion without touching `.gitignore`**: If `<cwd>` is inside a Git repo or worktree, resolve `git -C "<cwd>" rev-parse --git-path info/exclude` and append `.codex-collab/` once if absent (keeps `git status`, `git add .`, `codex_review`, and push scanners completely clean).
- **Single-writer rule**: **Only the Antigravity orchestrator writes/updates `handoff.md`**. Codex reads it as read-only Ground Truth and reports results in its turn output.
- **Itemize, never collapse**: Give every issue its own row and acceptance criterion—never merge multiple issues into one range row like `P1-1~10`.
- **Cleanup**: Remove `<cwd>/.codex-collab/handoff.md` (and empty `.codex-collab/`) once final acceptance passes, unless the user asks to keep it.

```markdown
# Collaboration Handoff (Temporary, Untracked)

## 1. Locked Contract & Core Definitions
- <API endpoints/schemas/invariants, OR math definitions/units/dataset splits/hyperparameters>

## 2. File & Directory Ownership
- **Antigravity**: <paths owned exclusively by orchestrator>
- **Codex (`exec`)**: <paths owned exclusively by Codex>
- **Codex (`audit`/`plan`)**: read-only across workspace

## 3. Itemized Issue & Verification Ledger
| ID | Severity | Exact Location | Status | Acceptance Criterion / Notes |
| :--- | :--- | :--- | :--- | :--- |
| R1-P0-1 | P0 | `path/to/file:line` | OPEN / FIXED / VERIFIED | <exact repro or invariant to sign off> |

## 4. Latest Host Verification Evidence
- <exact commands run on host, pass/fail counts, build consistency checks, or verbatim failure traces>
```

## Post-Exec Acceptance, Direct-Fix Red Line & 2-Pushback Circuit Breaker

1. **Always verify**: Inspect `git_status` / `git diff` and run real tests yourself—check scope fidelity, contract/math match, zero defensive bloat or silent `NaN` masking, and zero `TODO` stubs.
2. **Direct-Fix Red Line**: Localized clear defects (≤ 20–30 lines, e.g., argument `TypeError`, wrong return check, minor path/typo) **MUST be fixed directly by the orchestrator via `edit_file`**—never waste a Codex turn on trivial fixes.
3. **2-Pushback Cap**:
   - Pushback #1: Continue the same `thread_id` with exact line numbers & errors.
   - Pushback #2 failed: For complex root causes, audit with **Astra (`high`/`xhigh`)**, discard the polluted thread, and start a fresh thread (escalating effort if needed). For small remaining issues, the orchestrator takes over directly.
   - Still blocked: Trip the circuit breaker immediately (never delete/weaken tests) and present a concise blocker report with 2–3 options to the user.

## 4-Tier Windows Sandbox Escalation Ladder

- **Tier 0 (Default)**: `workspace-write` sandbox for pure code/algorithms/unit tests.
- **Tier 1 (Extra Paths)**: Pass `add_dirs` instead of lifting the sandbox.
- **Tier 2 (Host Run / Mechanical `flash`)**: Run single desktop COM/GUI checks (SolidWorks, MATLAB GUI, Excel COM) from host shell; for repetitive loops under a high-tier orchestrator, `invoke_subagent(TypeName="self", Model="flash", Workspace="inherit")` **strictly as a mechanical command runner & verbatim log extractor** (never let `flash` improvise fixes).
- **Tier 3 (Gated Autonomous `danger-full-access`)**: Only when tight Codex ↔ COM/GUI iteration is genuinely required AND **all 4 gates hold**: (1) Git repo with committed/backed-up baseline, (2) single-shot scope, (3) prompt explicitly forbids modifying external files/global env/registry, (4) prominently disclosed to the user.
- Only Antigravity drives Codex; never instruct Codex to invoke Antigravity.
