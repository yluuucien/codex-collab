---
name: codex-collab
description: >-
  Invoke local OpenAI Codex CLI (GPT-6.2-Astra / GPT-6.2-Sol) from Antigravity
  (using whichever orchestrator model the user selects in the UI, e.g., Neon,
  Carbon, etc.) across software development (backend architecture/implementation/review)
  and scientific research (math/formula verification, Reviewer-2 methodology audit,
  numerical/simulation code). Includes lean headless mode, parallel full-stack
  workflows, anti-defensive/anti-laziness dispatch templates, and token stats.
  Use whenever delegating to Codex, Astra, or Sol.
---

# Antigravity Orchestrator → Codex Universal Collaboration Skill

Use [codex_runner.py](./scripts/codex_runner.py) to invoke local OpenAI Codex CLI cleanly on Windows, macOS, and Linux without shell-quoting issues, desktop plugin token bloat, pipe deadlocks, or hardcoded WindowsApps version paths.

> **Orchestrator Model**: The Antigravity orchestrator automatically follows whichever model the user selects in the main UI (e.g., Neon, Carbon, Pro, Flash, etc.). This skill never pins or overrides the main UI model.

Runner path (resolve relative to this `SKILL.md` file, or use your platform's global plugin path):
- **Windows (PowerShell)**: `"$env:USERPROFILE\.gemini\config\plugins\codex-collab\skills\codex-collab\scripts\codex_runner.py"`
- **macOS / Linux**: `"$HOME/.gemini/config/plugins/codex-collab/skills/codex-collab/scripts/codex_runner.py"`

## Universal Division of Labor

| Domain | Antigravity Orchestrator (UI-selected model + MinerU + `flash` subagent) | Codex Astra (`plan` / `audit`) | Codex Sol (`exec` / `review`) |
| :--- | :--- | :--- | :--- |
| **Software / Full-Stack** | Frontend (UI/UX, CSS, components, interactions), API contract file, orchestration & final integration | Backend architecture, DB/concurrency design, P0/P1 plan & refactor audit | Backend multi-file coding, APIs/services/tests, pre-delivery `review` |
| **Research & Engineering** | Reading PDF/PPT papers (via MinerU), multimodal figure/chart analysis, literature synthesis, paper drafting/polishing, scientific plots/visualizations, `flash` broad scans | Math/formula verification, convergence & numerical stability checks, experiment design audit (leakage/baselines), harsh Reviewer-2 critique | Numerical kernels & simulation pipelines (Python/C++/MATLAB), batch experiment/ablation scripts |
| **General / Light Tasks** | Q&A, docs, learning, single-file tweaks (**handle directly, zero Codex quota**) | Optional devil's advocate on critical technical decisions | Only when multi-file code/script generation is needed |

## Role Presets (Balanced Default, Lean Headless Mode)

| Role | Default Model | Effort | Sandbox | Typical Use |
| :--- | :--- | :--- | :--- | :--- |
| `plan` | `gpt-6.2-astra` | `high` | `read-only` | Architecture / research methodology design & task breakdown |
| `audit` | `gpt-6.2-astra` | `high` | `read-only` | P0/P1 plan, code, math/formula, or Reviewer-2 methodology audit |
| `exec` | `gpt-6.2-sol` | `medium` | `workspace-write` | Backend / algorithm / simulation coding inside workspace |
| `review` | `gpt-6.2-sol` | `high` | `read-only` | Non-interactive `codex exec review` on uncommitted diff, branch, or commit |

- **Lean mode ON by default** (`--ignore-user-config`, plus `windows.sandbox="unelevated"` on Windows): strips Codex Desktop browser/CUA/PPT plugins & `node_repl` MCP (~20%+ fewer input tokens, faster startup, zero desktop popups). Pass `--with-user-config` only if desktop plugins/MCPs are explicitly needed.
- **Default tier** is `service_tier="default"` to conserve quota. Pass `--fast` only when explicitly requested.

## Invocation Patterns

Always invoke `codex_runner.py` with `python` (or `python3` on macOS/Linux). For multi-line or non-ASCII prompts, **write the prompt to a UTF-8 file first and pass `--prompt-file`** so shell quoting never corrupts text.

### 1. New Task (`plan` / `audit` / `exec`)

```powershell
python "$env:USERPROFILE\.gemini\config\plugins\codex-collab\skills\codex-collab\scripts\codex_runner.py" run `
  --role exec `
  --cd "<workspace_dir>" `
  --prompt-file "<utf8_prompt_file>"
```

Optional overrides:
- `--model gpt-6.2-astra` / `--model gpt-6.2-sol` / `--model gpt-6.1-terra`
- `--effort low|medium|high|xhigh|max|ultra`
- `--sandbox read-only|workspace-write|danger-full-access`
- `--worktree` (isolate changes in a Git worktree)
- `--fast` (priority speed tier)
- `--ephemeral` (do not persist throwaway session)
- `--with-user-config` (opt out of lean headless mode)
- `--image <path>` (attach screenshots/diagrams/equations)
- `--add-dir <dir>` (grant extra writable directory)

### 2. Multi-Turn Session Continuation (`resume`)

Every `run` outputs `=== CODEX META ===` JSON with `"session_id"`. Retain it to continue debating audit findings or send concrete diff/test pushback to the same session:

```powershell
python "$env:USERPROFILE\.gemini\config\plugins\codex-collab\skills\codex-collab\scripts\codex_runner.py" resume `
  --session "<session_id>" `
  --cd "<workspace_dir>" `
  --prompt-file "<utf8_followup_file>"
```

### 3. Pre-Delivery Code Review (`review`)

```powershell
python "$env:USERPROFILE\.gemini\config\plugins\codex-collab\skills\codex-collab\scripts\codex_runner.py" review `
  --cd "<git_repo_dir>"
```

Supports `--base <branch>`, `--commit <sha>`, `--title "<title>"`, `--prompt-file` (automatically prevents Codex CLI flag conflicts), and `--persist` (`review` defaults to `--ephemeral` to keep Codex Desktop's sidebar clean).

### 4. Diagnostics, Sessions & Token Stats

```powershell
python "$env:USERPROFILE\.gemini\config\plugins\codex-collab\skills\codex-collab\scripts\codex_runner.py" doctor
python "$env:USERPROFILE\.gemini\config\plugins\codex-collab\skills\codex-collab\scripts\codex_runner.py" sessions --limit 15 --cwd "<optional_project_filter>"
python "$env:USERPROFILE\.gemini\config\plugins\codex-collab\skills\codex-collab\scripts\codex_runner.py" stats --days 7
```

## Scenario Playbooks

### Playbook 1: Full-Stack Parallel Execution (Cuts Wall-Clock Time ~50%)
1. **Shared Contract First**: The orchestrator writes a concrete contract file (e.g., `docs/api-contract.md` or shared TypeScript/OpenAPI schema) as the single source of truth for routes, payloads, types, and status codes.
2. **Background Backend Dispatch**: Launch `codex_runner.py run --role exec` with `WaitMsBeforeAsync: 500` and `NotificationTimeoutSeconds: 300`, explicitly scoping Codex to backend paths only and pointing it to the contract file.
3. **Parallel Frontend Work**: Do **not** sit idle waiting—immediately implement the frontend against the exact same contract file while Codex runs in the background.
4. **Accept & Integrate**: When the background task notifies completion, inspect `=== WORKSPACE GIT STATUS ===` and `git diff`, verify zero unauthorized frontend edits or defensive bloat, run tests, and integrate end-to-end.

### Playbook 2: Scientific Research & Engineering Computing
1. **Literature & Problem Framing (Orchestrator + MinerU)**: Extract PDF/PPT papers with MinerU, inspect figures/tables, synthesize methods and gaps, and draft the modeling/experiment plan.
2. **Rigorous Math & Methodology Audit (Codex Astra `audit`)**: Send derivations, algorithm pseudocode, or experimental design to Astra using the Anti-Fluff Audit Template below (check derivation steps, boundary conditions, convergence, data leakage, fair baselines).
3. **Numerical / Simulation Implementation (Codex Sol `exec`)**: Dispatch algorithm kernels, data processing pipelines, or ablation scripts using the Anti-Defensive Exec Template with the Research/Numerical red lines enforced.
4. **Verification & Visualization (Orchestrator)**: Run sanity checks (conservation laws, analytical edge cases, reproducibility seeds), generate publication-quality plots/tables, and draft/polish paper sections. Optionally send the draft back to Astra `audit` in Reviewer-2 mode before submission.

## Dispatch Templates

### Template A: Anti-Defensive & Anti-Laziness `exec` Brief (Backend & Research)

Include these sections in `--prompt-file` for every `exec` dispatch:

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

Include these sections in `--prompt-file` for every `audit` dispatch:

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

## Post-Exec Acceptance Checklist (Orchestrator)

After Codex `exec` finishes, **never blindly trust its summary**:
1. **Scope check**: Inspect `=== WORKSPACE GIT STATUS ===`—ensure zero unauthorized edits outside the delegated scope (e.g., frontend files untouched).
2. **Contract / math fidelity**: Verify endpoints, types, formulas, units, and hyperparameters match 1:1.
3. **Zero defensive bloat or silent masking**: Inspect `git diff` for swallowed exceptions, fake fallbacks, `nan_to_num`/silent clipping, or dead legacy branches.
4. **Zero laziness & real run**: No `TODO`/stubs; run tests or sanity checks yourself.

## Retry Cap, Escalation & Circuit Breaker

- **Direct-Fix Red Line (No Overkill Codex Calls)**: Whenever a defect has already been localized to an exact file/line and requires a small, clear edit (roughly ≤ 20–30 lines, e.g., argument-count `TypeError`, wrong return-value check, minor path/typo/edge-case fix), **the orchestrator MUST fix it directly with `edit_file` and verify—NEVER call Codex `resume`/`exec` for trivial localized fixes**.

Never enter an infinite `resume` loop burning quota. Enforce a hard **2-pushback cap**:
1. **Pushback #1 (same session)**: Call `resume --session <id>` with exact file/line references, failing test output, or specific defensive bloat to strip.
2. **Pushback #2 failed → Escalate or take over (do NOT keep retrying the same tier/session)**:
   - **Complex root cause** (concurrency, algorithmic/numerical instability, subtle bug): Run `audit` with **Astra (`high` or `xhigh`)** to diagnose the true root cause, then discard the polluted session and start a **fresh clean `exec` session** (escalating to `--effort high` if needed).
   - **Small, well-understood remaining defects**: **The orchestrator takes over directly**, fixes the remaining lines, and runs full verification.
3. **Still blocked after escalation → Trip Circuit Breaker**: Stop all automatic retries immediately. Never delete/weaken tests or add silent fallbacks to fake a pass. Report to the user concisely: what was tried, exact blocker/root cause, and 2–3 concrete options (e.g., escalate to `Astra xhigh`, split scope, revise spec/assumption, or let the orchestrator rewrite).

## Execution Hygiene, Tiered Sandbox Escalation & Quota Saving

- **Windows Sandbox Capability Boundary**: Codex `workspace-write` runs in a restricted `unelevated` Windows sandbox. It cannot launch desktop COM/GUI applications (e.g., SolidWorks, ANSYS, Excel COM, MATLAB GUI) or write outside `--cd` without `--add-dir` (`Access denied 0x5`).
- **4-Tier Permission Escalation Ladder (Autonomous, Safety-Gated)**:
  1. **Tier 0 (Default)**: Keep `workspace-write` for coding, refactoring, and pure dry-run/unit tests.
  2. **Tier 1 (Extra Paths Only)**: Pass `--add-dir <dir>` instead of lifting the sandbox when only external read/write directories are needed.
  3. **Tier 2 (Host Run / Mechanical `flash` Runner)**: For single host checks—or when the UI model is already lightweight—run the external software from the orchestrator's host shell directly. For repetitive test loops under a high-tier orchestrator (Neon/Carbon/Pro), you may use `invoke_subagent(TypeName="self", Model="flash", Workspace="inherit", Role="Mechanical Host Test Runner")` **strictly as a mechanical command runner and verbatim log extractor** (give it the exact command and pass/fail checks; do **not** let `flash` improvise architectural fixes or complex `resume` prompts).
  4. **Tier 3 (Gated Autonomous `danger-full-access`)**: When a task genuinely needs Codex itself to iterate tightly against external COM/GUI apps or system tooling (and host/`flash` relay is impractical or too slow), the orchestrator may **autonomously** pass `--sandbox danger-full-access` for a single call **ONLY if ALL 4 safety gates hold**:
     - **Gate 1 (Backup Baseline)**: Target is a Git repo with clean/committed state (or explicit backup already taken). Never auto-escalate in an uncommitted or non-Git directory without user confirmation.
     - **Gate 2 (Single-Shot Scope)**: Apply only to the single `exec`/`resume` invocation that needs it; revert immediately to `workspace-write` afterward.
     - **Gate 3 (Prompt Hard Lock)**: Explicitly forbid editing files outside the workspace, deleting user/system directories, or altering global env/registry settings inside the `--prompt-file`.
     - **Gate 4 (Transparent Disclosure)**: Prominently inform the user whenever autonomous `danger-full-access` was used, why, and what commit/backup baseline protects the workspace.
- **Task Granularity**: Avoid stuffing 3+ heavy phases (e.g., setup + refactor + full external simulation) into a single `exec` call. Split large multi-stage work into focused sub-stages (~3–8 minutes each), verify between stages, and chain with `resume` or fresh sessions.
- **Timeout Recovery**: Even if a long `exec` times out (`exit_code: 124`, `timed_out: true`), `codex_runner.py` still outputs `=== CODEX META ===` (with `session_id`, `items_completed`, `touched_files`, `diag_log`), the last partial `agent_message`, and `=== WORKSPACE GIT STATUS ===`. Inspect what is already done and call `resume --session <id>` to finish cleanly instead of restarting from zero.
- **Runtime State Location**: Session history (`sessions.jsonl`) and auto-pruned diagnostic logs (`logs/`, latest 20 kept) are stored outside the plugin bundle under `~/.gemini/state/codex-collab/`.
- For blocking sequential calls (`audit` / `plan` / `review`), use `WaitMsBeforeAsync: 5000` and `NotificationTimeoutSeconds: 300`, then stop calling tools and wait for reactive wakeup (never poll).
- For full-stack parallel `exec`, use `WaitMsBeforeAsync: 500` and `NotificationTimeoutSeconds: 300`, then proceed immediately with frontend work while Codex runs in the background.
- Only Antigravity drives Codex; never instruct Codex to invoke Antigravity.
