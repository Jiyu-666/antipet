<div align="center">
  <img src="assets/hero-banner.png" width="100%" alt="Antipet Hero Banner" />
  <br /><br />
  <p>
    <img src="https://img.shields.io/badge/Platform-macOS-0D1117?style=for-the-badge&logo=apple&logoColor=white" alt="macOS" />
    <img src="https://img.shields.io/badge/Swift-5-F05138?style=for-the-badge&logo=swift&logoColor=white" alt="Swift 5" />
    <img src="https://img.shields.io/badge/Python-3.10+-3776AB?style=for-the-badge&logo=python&logoColor=white" alt="Python 3.10+" />
    <img src="https://img.shields.io/badge/Hook_Overhead-0_Tokens-10B981?style=for-the-badge" alt="0 Tokens" />
    <img src="https://img.shields.io/badge/License-MIT-7C3AED?style=for-the-badge" alt="MIT License" />
  </p>
  <p><strong>Native macOS Desktop Pet and Live Composer Ghosts with shared task state and a zero-token context advisor for Antigravity.</strong></p>
  <p>面向 Antigravity 多任务并行的原生 macOS 桌面伴侣、零 Token 上下文顾问与轻量输入框像素幽灵插件。</p>
</div>

---

## Preview / 界面预览

<div align="center">
  <img src="assets/card-preview.png" width="92%" alt="Antipet Floating Card & Status Pill Preview" />
  <p><em>Floating frosted task card with live Main / BTW tabs, token pills, actionable context warnings, and one-click Accessibility jump.</em></p>
</div>

---

## Built-in Skins & Live States / 内置皮肤与实时状态

Antipet ships with two built-in pixel companions (`builtin:pixel-ghost` and `builtin:pixel-bot`) and supports custom PNG, animated GIF, or multi-state sprite packs via the `hatch-pet-skin` skill.

<div align="center">
  <img src="assets/skins-states.png" width="92%" alt="Antipet Built-in Skins and Live States" />
</div>

---

## Why Antipet? / 为什么做 Antipet

When running multiple Antigravity conversations, `/btw` side threads, and multi-agent workflows simultaneously, two things easily slip through the cracks:

1. **Blocked or finished threads go unnoticed**: A background session stops to ask a confirmation question or finishes its run while you are focused in another window.
2. **Silent context & quota burn**: Even when a model has a 512K window and the bottom usage ring still looks green, crossing 150K–300K tokens or resuming cold after 5 minutes silently inflates token cost—or worse, over-provisioned/mismatched model tiers get flagged without understanding Teamwork/research context.

**Antipet** tracks Antigravity conversations in a native macOS desktop pet, interactive composer ghosts, or both. Either frontend can jump to a conversation and show advice from the zero-token local advisor.

---

## Architecture / 工作原理

**Option 3 · Shared Core + Dual Parallel Frontends · Native macOS Desktop Pet || Live Composer Ghosts**

```mermaid
flowchart LR
    A["Antigravity lifecycle hooks"] --> B["State bridge + zero-token advisor"]
    B -->|"State and advisor · 47921"| D["Native macOS Desktop Pet"]
    B -->|"State and advisor · 47922"| H["Ghost Hub"]
    D -->|"Authoritative task list when online"| H
    E[("Annotations + SQLite")] -.->|"Standalone reconciliation"| H
    H -->|"Authenticated snapshots · SSE"| G["Live Composer Ghosts"]
```

Each frontend can run independently. With DeskPet online, the hub uses its live task list so alerts cleared in DeskPet disappear from the composer too. In standalone mode the hub uses its own hook state, local annotations, and read-only SQLite summaries when available on Node 22.13+. The hub pauses polling when the last composer stream disconnects.

---

## Core Features / 核心特性

### 1. Native macOS Desktop Pet & Parallel Task Card
- **Floating status pill & character**: Compact non-activating panel (`⌥ + ⌘ + P` to toggle) displaying live pending alerts (`待确认` / `报错` / `已完成`) and active work (`运行中` / `后台`).
- **Main vs. BTW tabs**: Cleanly separates main conversations from `/btw` side threads while automatically filtering out internal system subagents.
- **One-click conversation jump**: Click any card row or the actionable bottom advisor bar to activate Antigravity and switch directly to that conversation via macOS Accessibility (with `Cmd+K` search fallback and zero-flash sidebar pressing).
- **Zero intrusion**: Silent by default (optional quiet macOS banner toggle), across-space float control (`Topmost` / `Floating` / `Normal`), auto-hide during other fullscreen apps, and never steals keyboard focus.

### 2. Zero-Token Context & Model-Tier Advisor (`advise_context.py`)
- **Zero prompt pollution**: Emits user-facing markdown via `systemMessage: ""` + `metadata.user_markdown`, adding **0 tokens** to model context and preserving prompt cache.
- **Empirical cost guardrails**:
  - Alerts at **150K / 200K / 300K** context thresholds (accounting for 512K window blind spots) and resets cleanly after `/compact`.
  - Detects **> 5 min idle cold-cache drops** and **uncompacted `/btw` first-turn cold reads**.
  - **Teamwork & research aware model-tier advice**: Inspects session history and orchestration tool usage (`invoke_subagent`, `send_message`, `run_workflow`, etc.) so multi-agent Teamwork controllers and scientific research main threads are never mistakenly told to downgrade to lightweight models.
- **Smart floating card telemetry**: Shows per-row token pills (color-coded by context level) and actionable tips right inside the pet's floating card, while hiding healthy finished conversations so completed chats clear automatically on click or view.

### 3. Built-in Agent Skills / 内置技能
- **`conversation-handoff`**: Say 「生成交接卡」 to distill a compact ≤30-line handoff card before starting a clean session, or 「体检当前对话」 / 「我现在该用什么模型档位」 for an on-demand health check via `advise_context.py --inspect`.
- **`hatch-pet-skin`**: List, hot-switch, import transparent PNG / animated GIF / multi-state packs (`idle`, `working`, `alert`, `error`, `done`, `sleep`), or generate new custom skins cleanly outside the repo.

### 4. Optional Composer Pixel Ghosts / 可选输入框像素幽灵
- **Ambient**: Shows 1–5 click-through pixel ghosts with local working-state effects. This is the default on a fresh install and uses no daemon or network.
- **Live**: Shows one interactive ghost per visible task, with an overflow list, context advisor cards, and click-to-jump. A ready alert clears after navigation is confirmed. The composer distinguishes a connected idle hub from an offline hub.
- **Safe fenced install & rollback**: Managed idempotently via `node scripts/pet-ctl.mjs ghosts on|off|status|config`, preserving all other custom CSS/JS rules byte-for-byte with atomic writes and automatic rollback on failure.

### 5. Local Security / 本地安全
- Every `PreToolUse` / `PreInvocation` hook unconditionally returns allow and **never blocks or modifies tool approval rules**.
- Local HTTP bridge binds strictly to `127.0.0.1:47921` protected by a per-user random `bridge-token` (`0600`).
- Ghost Hub binds to IPv4 loopback on a separate port. It checks `Host` and `Origin` and keeps separate `0600` control and UI tokens. Theme-patch receives only the UI token, scoped to snapshots, events, and dismissals.
- The hub writes its own state files. DeskPet retains sole write access to its task, advisor, and dismissal state. Before forwarding a dismiss, the hub checks the task against DeskPet's live status. The signed Desktop Pet endpoint accepts an ID-only dismiss, so a state change between the status check and the dismiss request remains possible.

---

## Requirements / 环境要求

- **Python 3.10+** and **Node.js 18+**
- **Antigravity IDE**
- **Native Desktop Pet** requires macOS (Apple Silicon or Intel). Xcode Command Line Tools are needed to build the native app from source.
- **Composer Ghosts** can run on its own where Antigravity and the theme-patch user extension are available.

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
| Composer Ghosts CLI & config | `node scripts/pet-ctl.mjs ghosts on \| off \| status \| config \| hub` (`~/Library/Application Support/DeskPet/composer-ghosts.json`) |
| On-demand advisor checkup | `python3 scripts/advise_context.py --inspect <conversationId> --json` |

---

## Optional Composer Ghosts / 输入框像素幽灵

Composer Ghosts starts disabled. Both modes require `chuanban-antigravity-theme-patch` with `customCss` and `customJs` enabled under `~/.gemini/antigravity/theme-patch/user`. Live mode requires the workbench to allow authenticated loopback requests. Its overlay carries the same positioning classes as the ambient overlay so theme-patch leaves it out of the composer tray styling. Installation preserves existing custom CSS and JS and requires no rebuild of the signed app.

Run the commands for your preferred setup from the plugin directory.

```bash
# Desktop-only
node scripts/pet-ctl.mjs ghosts off
node scripts/pet-ctl.mjs frontends desktop-auto-start on
node scripts/pet-ctl.mjs launch

# Composer-Ghosts-only (quit DeskPet if it is running)
node scripts/pet-ctl.mjs frontends desktop-auto-start off
node scripts/pet-ctl.mjs ghosts on --mode live

# Dual
node scripts/pet-ctl.mjs frontends desktop-auto-start on
node scripts/pet-ctl.mjs ghosts on --mode live
node scripts/pet-ctl.mjs launch
```

Use `ghosts on --mode ambient` for the original decorative ghosts. Both modes accept `--placement top-edge|inside`, `--motion calm|active|still`, `--size 16–32`, and `--opacity 0.2–1.0`. Set ambient sprite count with `--count 1–5`. For live mode, use `--max-ghosts 1–6` (default 5), `--hide-when-idle true|false` (default false), and `--port 1025–65535` (default 47922, separate from the Desktop Pet port).

`ghosts config` saves preferences and refreshes installed blocks. `ghosts off` disables hook-driven hub startup, removes the fenced blocks, and stops the hub. Use `ghosts hub start|stop|status` for daemon control and `frontends status` to inspect the setup. The desktop autostart override lives in `frontends.json` and takes precedence over Swift's `config.json`.

---

## Development & Tests / 开发与测试

Run the Python advisor test suite:
```bash
python3 -m unittest discover -s tests -v
```

Run the Composer Ghosts Node test suite:
```bash
node --test tests/test_composer_ghosts.mjs tests/test_ghost_hub.mjs
```

Syntax/typecheck Swift app without overwriting your signed bundle:
```bash
swiftc -typecheck -swift-version 5 app/DeskPet.swift
```

---

## License

[MIT](LICENSE)
