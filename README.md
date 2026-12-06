<div align="center">
  <img src="assets/hero-banner.png" width="100%" alt="Antipet Hero Banner" />
  <br /><br />
  <p>
    <img src="https://img.shields.io/badge/Mode-Desktop_Pet_%7C%7C_Composer_Ghosts-7C3AED?style=for-the-badge" alt="Dual Mode" />
    <img src="https://img.shields.io/badge/Platform-macOS_%2B_IDE_Overlay-0D1117?style=for-the-badge&logo=apple&logoColor=white" alt="macOS and IDE Overlay" />
    <img src="https://img.shields.io/badge/Swift-5-F05138?style=for-the-badge&logo=swift&logoColor=white" alt="Swift 5" />
    <img src="https://img.shields.io/badge/Node.js-18+-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node.js 18+" />
    <img src="https://img.shields.io/badge/Python-3.10+-3776AB?style=for-the-badge&logo=python&logoColor=white" alt="Python 3.10+" />
    <img src="https://img.shields.io/badge/Hook_Overhead-0_Tokens-10B981?style=for-the-badge" alt="0 Tokens" />
    <img src="https://img.shields.io/badge/License-MIT-6366F1?style=for-the-badge" alt="MIT License" />
  </p>
  <p><strong>Dual-mode companion and zero-token context advisor for Antigravity — run the native macOS Desktop Pet, Live Interactive Composer Ghosts, or both in sync.</strong></p>
  <p>面向 Antigravity 多任务并行的共享内核双模式伴侣：原生 macOS 桌面宠物 || 实时互动输入框对话幽灵，支持独立单开或双开实时联动，内置零 Token 上下文与模型档位顾问。</p>
</div>

---

## Dual Frontends · Three Ways to Run / 双模式 · 三种运行方式

Antipet uses a **Shared Core + Dual Parallel Frontends** architecture. Both frontends subscribe to the exact same lifecycle hooks and zero-token context advisor, and you can pick whichever combination fits your workflow:

| Mode / 模式 | What Runs / 启动组件 | Platform / 平台 | Best For / 适用场景 |
| :--- | :--- | :--- | :--- |
| **Desktop Pet Only** (仅桌面宠物) | Native macOS `DeskPet.app` (`:47921`) | macOS | Monitoring parallel chats from anywhere on screen, even when Antigravity is behind other windows (`⌥ + ⌘ + P`). |
| **Composer Ghosts Only** (仅输入框幽灵) | `Ghost Hub` (`:47922`) + IDE composer overlay *(or zero-daemon `ambient` mode)* | Any OS with Antigravity + `theme-patch` | Keeping 1-to-1 interactive task ghosts right on the Antigravity composer with zero Swift build and no Accessibility permission. |
| **Dual Synced Mode** (双开实时联动) | `DeskPet.app` (`:47921`) + `Ghost Hub` (`:47922`) + composer overlay | macOS | Full experience: desktop alerts when away from IDE + composer ghosts while typing; dismissing a finished alert syncs across both. |

---

## Preview / 界面预览

### Mode 1 · Native macOS Desktop Pet / 原生桌面宠物模式

<div align="center">
  <img src="assets/card-preview.png" width="92%" alt="Antipet Native macOS Desktop Pet Floating Card Preview" />
  <p><em>Native macOS floating frosted task card with live Main / BTW tabs, token pills, actionable context warnings, and one-click Accessibility jump.</em></p>
</div>

### Mode 2 · Live Interactive Composer Ghosts / 实时输入框对话幽灵模式

<div align="center">
  <img src="assets/composer-ghosts-preview.png" width="92%" alt="Antipet Live Interactive Composer Ghosts Preview" />
  <p><em>Free-roaming 1-to-1 pixel ghosts perched along the Antigravity composer bar — state-based personalities, smooth fade-in/fade-out &amp; hop-dissolve exits, theme-adaptive status glow, pastel aurora idle cycling, hover braking &amp; gaze tracking, encounter pixel emotes, typing peek, right-click poke, and one-click conversation jump.</em></p>
</div>

---

## Built-in Skins & Live States / 内置皮肤与实时状态

Antipet ships with two built-in pixel companions (`builtin:pixel-ghost` and `builtin:pixel-bot`) and supports custom PNG, animated GIF, or multi-state sprite packs via the `hatch-pet-skin` skill.

<div align="center">
  <img src="assets/skins-states.png" width="92%" alt="Antipet Built-in Skins and Live States" />
</div>

In **Live Composer Ghosts** mode, every active conversation maps 1-to-1 to a persistent pixel ghost roaming freely along the Antigravity composer bar (with a stationary `+N` overflow button pinned on the right when active chats exceed your cap):

| State / 状态 | Badge | Visual Cue / 外观与动画 | Behavior / 交互表现 |
| :--- | :---: | :--- | :--- |
| **Needs Input** (`待确认`) | `?` | Warm amber body + stronger glow + waving hop | Actively drifts toward the center band (spread apart cleanly); hover brakes it to show the advisor card; left-click jumps instantly, right-click pokes. |
| **Error** (`报错`) | `×` | Coral red body + alert glow + waving hop | Drifts toward the center band so failed runs stand out immediately above the composer. |
| **Ready** (`已完成`) | `✓` | Mint green body + gentle glow + cheerful stroll | Click to jump; once navigation is confirmed, plays a playful hop-and-sparkle dissolve (synced with DeskPet). |
| **Running** (`运行中`) | — | Ice-blue tint + bright cyan eyes & rising spark | Cruises briskly across the track; shows live active work and token-tier pill on hover. |
| **Background** (`后台`) | `☾` | Soft lavender + dreamy glow + sleepy half-closed eyes | Drifts slowly with long rests so background tasks stay calm and unobtrusive. |
| **Idle** (`待机`) | `Zz` | Pastel aurora color-cycling resting ghost + sleepy eyes | Drifts lazily when connected with no active alerts (left or right click to poke; hides with `--hide-when-idle true`). |

---

## Why Antipet? / 为什么做 Antipet

When running multiple Antigravity conversations, `/btw` side threads, and multi-agent workflows simultaneously, two things easily slip through the cracks:

1. **Blocked or finished threads go unnoticed**: A background session stops to ask a confirmation question or finishes its run while you are focused in another chat or window.
2. **Silent context & quota burn**: Even when a model has a 512K window and the bottom usage ring still looks green, crossing 150K–300K tokens or resuming cold after 5 minutes silently inflates token cost—or worse, over-provisioned/mismatched model tiers get flagged without understanding Teamwork/research context.

**Antipet** solves both through a single local state core with two parallel frontends: a native macOS Desktop Pet and Live Interactive Composer Ghosts inside Antigravity. Both frontends show real-time task state, surface zero-token context advice, and jump straight to the target conversation (including `/btw` side threads) in one click.

---

## Architecture / 工作原理

**Shared Core + Dual Parallel Frontends / 共享内核 + 双并列前端（Native macOS Desktop Pet || Live Composer Ghosts）**

```mermaid
flowchart LR
    A["Antigravity lifecycle hooks"] --> B["State bridge + zero-token advisor"]
    B -->|"State and advisor · 47921"| D["Native macOS Desktop Pet"]
    B -->|"State and advisor · 47922"| H["Ghost Hub"]
    D -->|"Authoritative task list when online"| H
    E[("Annotations + SQLite")] -.->|"Standalone reconciliation"| H
    H -->|"Authenticated snapshots · SSE"| G["Live Composer Ghosts"]
```

- **Dual Synced Mode**: When `DeskPet.app` is online, `Ghost Hub` mirrors its live task list and forwards dismissals, so clearing an alert on either frontend updates the other immediately.
- **Standalone Ghosts Mode**: When running without `DeskPet.app`, `Ghost Hub` reconciles task state directly from lifecycle hooks, local annotations (`~/.gemini/antigravity/annotations/*.pbtxt`), and read-only SQLite conversation summaries (when available on Node 22.13+).
- **Zero Idle Waste**: `Ghost Hub` automatically pauses background polling whenever the last composer SSE stream disconnects.

---

## Core Features / 核心特性

### 1. Native macOS Desktop Pet & Parallel Task Card / 原生 macOS 桌面宠物
- **Floating status pill & character**: Compact non-activating panel (`⌥ + ⌘ + P` to toggle) displaying live pending alerts (`待确认` / `报错` / `已完成`) and active work (`运行中` / `后台`).
- **Main vs. BTW tabs**: Cleanly separates main conversations from `/btw` side threads while automatically filtering out internal system subagents.
- **One-click conversation jump**: Click any card row or the actionable bottom advisor bar to activate Antigravity and switch directly to that conversation via macOS Accessibility (with `Cmd+K` search fallback and zero-flash sidebar pressing).
- **Zero intrusion**: Silent by default (optional quiet macOS banner toggle), across-space float control (`Topmost` / `Floating` / `Normal`), auto-hide during other fullscreen apps, and never steals keyboard focus.

### 2. Live Interactive Composer Ghosts / 实时互动输入框对话幽灵
- **Unified roaming engine across `live` & `ambient` modes**:
  - **`live` (Interactive Task Sync)**: Reconciles persistent 1-to-1 conversation ghosts in place (plus a fixed right-edge `+N` overflow button), with state-driven movement personalities, hover/focus fading portal cards showing task title, status pill, token tier, and zero-token advisor tips, instant zero-delay left-click navigation (supporting split panes and `/btw` side threads), and arrival-confirmed auto-dismiss for finished alerts.
  - **`ambient` (Pure Decorative)**: Zero-daemon, zero-network fallback displaying 1–5 pastel aurora-cycling pixel ghosts sharing the same roaming, encounter, micro-expression, and top-edge poke engine (click-through when placed `inside`).
- **Smooth transitions & living color palette**:
  - Natural fade-in/fade-out with subtle float for ghost lifecycle and popover cards, plus a playful upward hop-and-sparkle dissolve when manually dismissing an alert or clearing a `ready` ghost.
  - Smooth color morphing across state transitions, gentle same-hue breathing with light/dark theme-adaptive soft glow, and continuous pastel aurora color drift for idle and ambient ghosts.
- **Five layers of micro-interaction**:
  - **Pointer braking & gaze**: Approaching or hovering smoothly brakes a ghost to a stop, lifts/blushes it softly, and turns its eyes toward the cursor.
  - **Ghost-to-ghost encounters**: Roaming ghosts keep clean spacing, briefly pause face-to-face when meeting, and exchange crisp CSS pixel-art hearts or sparkles before drifting apart.
  - **16×16 grid micro-expressions**: Natural random blinking, direction-following gaze, sleepy half-closed eyes in `idle`/`background`, and bright cyan eyes in `running`.
  - **Composer typing peek**: Gently glances downward and nods softly while you type (restrained in `calm`, perkier in `active`), returning to idle roaming 2 seconds after you stop.
  - **Poke Easter egg**: Right-click any live task ghost (keeping left-click jump zero-delay) or left/right-click idle and top-edge ambient ghosts for a playful bounce, shimmer burst, and pixel emote.
- **Efficient motion & safe fenced install**: Drives all mounted overlays from one shared `requestAnimationFrame` loop and one authenticated SSE stream per document, auto-pausing when the window is hidden, `motion` is `still`, or `prefers-reduced-motion` is enabled. Installed idempotently via `node scripts/pet-ctl.mjs ghosts on|off|status|config`, preserving all other custom CSS/JS rules byte-for-byte with atomic writes and rollback.

### 3. Zero-Token Context & Model-Tier Advisor / 零 Token 上下文与档位顾问 (`advise_context.py`)
- **Zero prompt pollution**: Emits user-facing markdown via `systemMessage: ""` + `metadata.user_markdown`, adding **0 tokens** to model context and preserving prompt cache.
- **Empirical cost guardrails**:
  - Alerts at **150K / 200K / 300K** context thresholds (accounting for 512K window blind spots) and resets cleanly after `/compact`.
  - Detects **> 5 min idle cold-cache drops** and **uncompacted `/btw` first-turn cold reads**.
  - **Teamwork & research aware model-tier advice**: Inspects session history and orchestration tool usage (`invoke_subagent`, `send_message`, `run_workflow`, etc.) so multi-agent Teamwork controllers and scientific research main threads are never mistakenly told to downgrade to lightweight models.
- **Unified telemetry on both frontends**: Pushes per-conversation token pills and actionable suggestions to both the Desktop Pet floating card and Live Composer Ghost hover cards.

### 4. Built-in Agent Skills / 内置技能
- **`conversation-handoff`**: Say 「生成交接卡」 to distill a compact ≤30-line handoff card before starting a clean session, or 「体检当前对话」 / 「我现在该用什么模型档位」 for an on-demand health check via `advise_context.py --inspect`.
- **`hatch-pet-skin`**: List, hot-switch, import transparent PNG / animated GIF / multi-state packs (`idle`, `working`, `alert`, `error`, `done`, `sleep`), or generate new custom skins cleanly outside the repo.

### 5. Local Security / 本地安全
- Every `PreToolUse` / `PreInvocation` hook unconditionally returns allow and **never blocks or modifies tool approval rules**.
- Local HTTP bridge binds strictly to `127.0.0.1:47921` protected by a per-user random `bridge-token` (`0600`).
- `Ghost Hub` binds strictly to IPv4 loopback (`127.0.0.1:47922`), enforces `Host` and `Origin` allowlists, verifies hub identity before sending control payloads, and separates `0600` control (`hub-control-token`) and browser UI (`hub-ui-token`) tokens so `theme-patch` only receives least-privilege UI credentials.
- `Ghost Hub` stores its standalone state in its own `hub-*.json` files while `DeskPet.app` retains sole write access to its own state files. Before forwarding a dismiss, the hub verifies the task against DeskPet's live status (note: DeskPet's signed `/dismiss` endpoint is ID-only, so a sub-millisecond race window remains if DeskPet changes state in that instant).

---

## Requirements / 环境要求

- **Python 3.10+** and **Node.js 18+** *(Node 22.13+ enables optional read-only SQLite summary reconciliation in standalone Ghosts mode)*
- **Antigravity IDE**
- **Native Desktop Pet**: macOS (Apple Silicon or Intel) + Xcode Command Line Tools to build from source
- **Composer Ghosts**: `chuanban-antigravity-theme-patch` with `customCss` and `customJs` enabled under `~/.gemini/antigravity/theme-patch/user` (works without building `DeskPet.app`)

---

## Quick Start / 快速安装

### 1. Clone & Link the Shared Core Plugin
```bash
git clone https://github.com/Jiyu-666/antipet.git
cd antipet
mkdir -p ~/.gemini/config/plugins
ln -s "$(pwd)" ~/.gemini/config/plugins/desk-pet
```

### 2. Enable Your Preferred Frontend(s)

#### Path A — Native macOS Desktop Pet (仅桌面宠物)
```bash
bash app/build.sh --launch
```
On first launch, grant macOS Accessibility permission for one-click conversation jump and active-view sync:
- Open **System Settings → Privacy & Security → Accessibility**
- Enable **DeskPet** (`app/DeskPet.app`)

> Note: Recompiling with ad-hoc signing (`codesign --sign -`) updates the app signature; if click-to-jump stops responding after a rebuild, toggle DeskPet off/on once in Accessibility settings.

#### Path B — Live Composer Ghosts Only (仅实时输入框幽灵 · 无需编译 Swift)
```bash
node scripts/pet-ctl.mjs frontends desktop-auto-start off
node scripts/pet-ctl.mjs ghosts on --mode live
```

#### Path C — Dual Synced Mode (双开实时联动)
```bash
bash app/build.sh --launch
node scripts/pet-ctl.mjs frontends desktop-auto-start on
node scripts/pet-ctl.mjs ghosts on --mode live
```

---

## Frontend Controls & CLI / 双模式切换与命令行控制

Switch modes anytime from the plugin directory without rebuilding the signed macOS app:

```bash
# 1. Desktop Pet only (仅桌面宠物)
node scripts/pet-ctl.mjs ghosts off
node scripts/pet-ctl.mjs frontends desktop-auto-start on
node scripts/pet-ctl.mjs launch

# 2. Live Composer Ghosts only (仅实时对话幽灵；若桌宠已开可手动退出)
node scripts/pet-ctl.mjs frontends desktop-auto-start off
node scripts/pet-ctl.mjs ghosts on --mode live

# 3. Dual Synced Mode (双开同步)
node scripts/pet-ctl.mjs frontends desktop-auto-start on
node scripts/pet-ctl.mjs ghosts on --mode live
node scripts/pet-ctl.mjs launch

# 4. Pure Decorative Ambient Ghosts (纯装饰无后台模式)
node scripts/pet-ctl.mjs ghosts on --mode ambient --count 3
```

### Composer Ghosts Options & Daemon Commands
- **Common visual flags** (`live` & `ambient`): `--placement top-edge|inside`, `--motion calm|active|still`, `--size 16–32`, `--opacity 0.2–1.0`.
- **Ambient-only flag**: `--count 1–5`.
- **Live-only flags**: `--max-ghosts 1–6` (default `5`), `--hide-when-idle true|false` (default `false`), `--port 1025–65535` (default `47922`).
- **Config & lifecycle**:
  - `node scripts/pet-ctl.mjs ghosts config [flags]` — saves preferences and refreshes the fenced theme-patch blocks.
  - `node scripts/pet-ctl.mjs ghosts off` — disables hook-driven hub startup, cleanly removes fenced blocks, and stops the hub.
  - `node scripts/pet-ctl.mjs ghosts hub start|stop|status` — manage the `Ghost Hub` daemon directly.
  - `node scripts/pet-ctl.mjs frontends status` — inspect active Desktop Pet autostart, Composer Ghosts mode, and Hub health in one command.

---

## Shortcuts, Controls & Directories / 快捷键与目录

| Item | Path / Shortcut |
| :--- | :--- |
| Toggle Desktop Pet visibility | `⌥ + ⌘ + P` (`Option + Command + P`) |
| Built-in skins | `builtin:pixel-ghost` (default), `builtin:pixel-bot` |
| Custom skins directory | `~/Library/Application Support/DeskPet/skins/` |
| Desktop Pet config | `~/Library/Application Support/DeskPet/config.json` |
| Dual-frontend autostart override | `~/Library/Application Support/DeskPet/frontends.json` |
| Composer Ghosts config | `~/Library/Application Support/DeskPet/composer-ghosts.json` |
| Theme-patch user files | `~/.gemini/antigravity/theme-patch/user/custom.{css,js}` |
| Skin & Desktop Pet CLI | `node scripts/pet-ctl.mjs status \| skins \| set-skin <id> \| reset-position` |
| Dual-mode & Ghosts CLI | `node scripts/pet-ctl.mjs frontends status \| ghosts <status\|on\|off\|config\|hub>` |
| On-demand advisor checkup | `python3 scripts/advise_context.py --inspect <conversationId> --json` |

---

## Development & Tests / 开发与测试

Run the Python advisor & Ghost Hub push test suite:
```bash
python3 -m unittest discover -s tests -v
```

Run the Composer Ghosts & Ghost Hub Node test suite:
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
