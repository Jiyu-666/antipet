<div align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="Antipet Logo" />
  <h1>Antipet</h1>
  <p><strong>A native macOS floating companion & zero-token context advisor for Antigravity parallel workflows</strong></p>
  <p>面向 Antigravity 多任务并行的原生 macOS 桌面伴侣与零 Token 消耗上下文顾问插件</p>
</div>

---

## Why Antipet? / 为什么做 Antipet

When running multiple Antigravity conversations, `/btw` side threads, and multi-agent workflows simultaneously, two things easily slip through the cracks:

1. **Blocked or finished threads go unnoticed**: A background session stops to ask a confirmation question or finishes its run while you are focused in another window.
2. **Silent context & quota burn**: Even when a model has a 512K window and the bottom usage ring still looks green, crossing 150K–300K tokens or resuming cold after 5 minutes silently inflates token cost—or worse, over-provisioned/mismatched model tiers get flagged without understanding Teamwork/research context.

**Antipet** puts a lightweight native macOS desktop pet (`DeskPet.swift`) on your screen that tracks every active conversation in real time, lets you jump straight into any thread with one click, and runs a zero-token local advisor hook—all while remaining **strictly read-only**.

---

## Core Features / 核心特性

### 1. Native macOS Desktop Pet & Parallel Task Card
- **Floating status pill & character**: Compact non-activating panel (`⌥ + ⌘ + P` to toggle) displaying live pending alerts (`待确认` / `报错` / `已完成`) and active work (`运行中` / `后台`).
- **Main vs. BTW tabs**: Cleanly separates main conversations from `/btw` side threads while automatically filtering out internal system subagents.
- **One-click conversation jump**: Click any card row or the bottom advisor bar to activate Antigravity and switch directly to that conversation via macOS Accessibility (with `Cmd+K` search fallback and zero-flash sidebar pressing).
- **Zero intrusion**: Silent by default (optional quiet macOS banner toggle), across-space float control (`Topmost` / `Floating` / `Normal`), auto-hide during other fullscreen apps, and never steals keyboard focus.

### 2. Zero-Token Context & Model-Tier Advisor (`advise_context.py`)
- **Zero prompt pollution**: Emits user-facing markdown via `systemMessage: ""` + `metadata.user_markdown`, adding **0 tokens** to model context and preserving prompt cache.
- **Empirical cost guardrails**:
  - Alerts at **150K / 200K / 300K** context thresholds (accounting for 512K window blind spots) and resets cleanly after `/compact`.
  - Detects **> 5 min idle cold-cache drops** and **uncompacted `/btw` first-turn cold reads**.
  - **Teamwork & research aware model-tier advice**: Inspects session history and orchestration tool usage (`invoke_subagent`, `send_message`, `run_workflow`, etc.) so multi-agent Teamwork controllers and scientific research main threads are never mistakenly told to downgrade to lightweight models.
- **Live floating card telemetry**: Shows per-row token pills (color-coded by context level) and actionable tips right inside the pet's floating card, with one-click dismiss on both task rows and the bottom advisor bar.

### 3. Built-in Agent Skills / 内置技能
- **`conversation-handoff`**: Say 「生成交接卡」 to distill a compact ≤30-line handoff card before starting a clean session, or 「体检当前对话」 / 「我现在该用什么模型档位」 for an on-demand health check via `advise_context.py --inspect`.
- **`hatch-pet-skin`**: List, hot-switch, import transparent PNG / animated GIF / multi-state packs (`idle`, `working`, `alert`, `error`, `done`, `sleep`), or generate new custom skins cleanly outside the repo.

### 4. Strictly Read-Only Architecture / 严格只读安全设计
- Every `PreToolUse` / `PreInvocation` hook unconditionally returns allow and **never blocks or modifies tool approval rules**.
- Local HTTP bridge binds strictly to `127.0.0.1:47921` protected by a per-user random `bridge-token` (`0600`).
- Local state reconciler reads Antigravity SQLite/transcripts strictly in read-only mode (`SQLITE_OPEN_READONLY` / `mode=ro`).

---

## Requirements / 环境要求

- **macOS** (Apple Silicon or Intel) with **Xcode Command Line Tools** (`swiftc`)
- **Python 3.10+** and **Node.js 18+**
- **Antigravity IDE**

---

## Quick Start / 快速安装

### 1. Clone & Build the Native App
```bash
git clone https://github.com/Jiyu-666/antipet.git
cd antipet
bash app/build.sh --launch
```

### 2. Link as an Antigravity Plugin
```bash
mkdir -p ~/.gemini/config/plugins
ln -s "$(pwd)" ~/.gemini/config/plugins/desk-pet
```

### 3. Grant Accessibility Permission (For One-Click Conversation Jump)
On first launch, macOS requires Accessibility permission for click-to-jump and Antigravity active-view sync:

- Open **System Settings → Privacy & Security → Accessibility**
- Enable **DeskPet** (`app/DeskPet.app`)

> Note: Recompiling with ad-hoc signing (`codesign --sign -`) updates the app signature; if click-to-jump stops responding after a rebuild, toggle DeskPet off/on once in Accessibility settings.

---

## Shortcuts, Controls & Directories / 快捷键与目录

| Item | Path / Shortcut |
| --- | --- |
| Toggle pet visibility | `⌥ + ⌘ + P` (`Option + Command + P`) |
| Built-in skins | `builtin:pixel-ghost` (default), `builtin:pixel-bot` |
| Custom skins directory | `~/Library/Application Support/DeskPet/skins/` |
| Runtime config & state | `~/Library/Application Support/DeskPet/config.json` |
| Skin & live CLI helper | `node scripts/pet-ctl.mjs status \| skins \| set-skin <id>` |
| On-demand advisor checkup | `python3 scripts/advise_context.py --inspect <conversationId> --json` |

---

## Development & Tests / 开发与测试

Run the Python advisor test suite:
```bash
python3 -m unittest discover -s tests -v
```

Syntax/typecheck Swift app without overwriting your signed bundle:
```bash
swiftc -typecheck -swift-version 5 app/DeskPet.swift
```

---

## License

[MIT](LICENSE)
