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
  <p><strong>Native macOS floating desktop companion, zero-token context advisor &amp; lightweight composer pixel ghosts for Antigravity parallel workflows.</strong></p>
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

**Antipet** puts a lightweight native macOS desktop pet (`DeskPet.swift`) on your screen that tracks every active conversation in real time, lets you jump straight into any thread with one click, and runs a zero-token local advisor hook—all while remaining **strictly read-only**.

---

## Architecture / 工作原理

```mermaid
flowchart LR
    A["Antigravity IDE<br/>(Lifecycle Hooks)"] -->|"Pre/PostToolUse, Stop<br/>(always returns allow)"| B["hook-bridge.mjs<br/>(Node.js)"]
    A -->|"SessionStart / Stop"| C["advise_context.py<br/>(0-Token Markdown + Telemetry)"]
    B -->|"127.0.0.1:47921/state<br/>X-DeskPet-Token"| D["DeskPet.app<br/>(Native SwiftUI/AppKit)"]
    C -->|"127.0.0.1:47921/advisor"| D
    E[("SQLite + Transcripts<br/>(Read-Only Local Truth)")] -.->|"5s Reconcile Sync"| D
    D -->|"macOS Accessibility<br/>Zero-Flash Click-to-Jump"| A
```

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
- **Zero-rebuild composer companion**: Floats 1–5 crisp 16×16 pixel ghosts (`top-edge` or `inside`) along Antigravity's input box via `chuanban-antigravity-theme-patch` (`user/custom.css` + `user/custom.js`) without recompiling `DeskPet.app` or touching macOS Accessibility permissions.
- **State-reactive & fanless-Mac friendly**: Glows cyan with a subtle pixel spark while the agent is actively running, uses pure GPU-compositor CSS transforms (no JS `requestAnimationFrame` loops), and freezes animations immediately when the window goes hidden or `prefers-reduced-motion` is enabled.
- **Safe fenced install & rollback**: Managed idempotently via `node scripts/pet-ctl.mjs ghosts on|off|status|config`, preserving all other custom CSS/JS rules byte-for-byte with atomic writes and automatic rollback on failure.

### 5. Strictly Read-Only Security Design / 严格只读安全设计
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
| Composer Ghosts CLI & config | `node scripts/pet-ctl.mjs ghosts on \| off \| status \| config` (`~/Library/Application Support/DeskPet/composer-ghosts.json`) |
| On-demand advisor checkup | `python3 scripts/advise_context.py --inspect <conversationId> --json` |

---

## Optional Composer Ghosts / 输入框像素幽灵

Composer Ghosts adds lightweight, click-through pixel ghosts to the Antigravity composer (replicating Antipet's built-in `16×16` pixel-ghost sprite). It starts disabled and requires `chuanban-antigravity-theme-patch` with `~/.gemini/antigravity/theme-patch/user` and both `customCss` / `customJs` enabled. Enabling or tuning it requires **no `DeskPet.app` rebuild** and keeps your macOS Accessibility signature intact.

输入框像素幽灵为可选轻量挂件，默认关闭，通过主题补丁的用户扩展层热重载生效（2.5 秒内即时更新），无需重新编译桌宠应用，也不影响一键跳转的辅助功能授权。

```bash
node scripts/pet-ctl.mjs ghosts on
node scripts/pet-ctl.mjs ghosts status
node scripts/pet-ctl.mjs ghosts config --count 4 --placement top-edge --motion active --size 24 --opacity 0.90
node scripts/pet-ctl.mjs ghosts off
```

Both `on` and `config` accept `--count` (`1–5`, default `3`), `--placement` (`top-edge` default or `inside`), `--motion` (`calm` default, `active`, or `still`), `--size` (`16–32` px, default `22`), and `--opacity` (`0.2–1.0`, default `0.92`). `config` persists preferences even while disabled and hot-refreshes immediately when enabled; `off` strips only the fenced Antipet blocks while preserving all other user styles verbatim.

---

## Development & Tests / 开发与测试

Run the Python advisor test suite:
```bash
python3 -m unittest discover -s tests -v
```

Run the Composer Ghosts Node test suite:
```bash
node --test tests/test_composer_ghosts.mjs
```

Syntax/typecheck Swift app without overwriting your signed bundle:
```bash
swiftc -typecheck -swift-version 5 app/DeskPet.swift
```

---

## License

[MIT](LICENSE)
