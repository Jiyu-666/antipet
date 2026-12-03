---
name: conversation-handoff
description: Generate a compact 30-line handoff card before starting a fresh conversation so you keep full main-thread continuity without dragging 200K+ tokens, OR run an on-demand health and model-tier checkup for the current conversation. Use when the user asks to "生成交接卡", "打包交接摘要", "换新对话怎么带上下文", "体检当前对话", or "我现在该用什么模型档位".
---

# Conversation Handoff & Checkup Skill

This skill works hand-in-hand with the `desk-pet` plugin's zero-token conversation cost reminders and live floating-card status panel.

## Mode A: Generate a 30-Line Handoff Card (生成交接卡)

Use this when the user wants to switch to a fresh conversation (or open a clean side-task) without paying 200K+ context or uncached `btw` costs.

1. **Choose destination file**:
   - If the user has an active workspace, write to `<workspace>/.handoff/handoff-YYYYMMDD-<short-topic>.md` (or `<workspace>/handoff-<short-topic>.md` if they prefer).
   - If there is no active workspace, write to `~/.gemini/antigravity/scratch/handoffs/handoff-YYYYMMDD-<short-topic>.md`.
2. **Keep it strictly compact (≤ 30 lines, plain Chinese, concrete paths & decisions)**:
   Include only 5 tight sections:
   - **当前目标**（1–2 行：要做成什么，做到什么算完成）
   - **已确认事实与改动**（3–8 行：精确文件路径、已验证结论、现存进程或配置）
   - **关键约束与边界**（2–5 行：不可破坏的规则、已否决方案及原因）
   - **待办与下一步**（2–5 行：新对话接手后第一步直接做什么）
   - **新对话建议模型档位**（1 行：明确建议轻量档 / 主力均衡档 / 重型深思档及原因）
3. **Give the user a ready-to-paste starter prompt** for the new conversation referencing the file path (so the new chat starts under ~15K tokens while retaining 100% of the decisions).

## Mode B: On-Demand Conversation & Model-Tier Checkup (对话体检 / 建议模型档位)

Use this when the user asks about the current conversation's health, context economy, cache behavior, or which model tier fits the current conversation right now.

1. Run the read-only inspector script on the current conversation ID:
   ```bash
   python3 ~/.gemini/config/plugins/desk-pet/scripts/advise_context.py --inspect <conversationId> --json
   ```
2. Present a concise, plain-Chinese dialectical summary covering:
   - Current context size vs the 200K high-context cliff (noting if the bottom ring appears green due to a 512K window)
   - Latest cache hit rate and idle gap risk
   - Current model vs recommended model tier (and when to step up or step down)
   - Concrete next action (keep going / run `/compact` / generate a 30-line handoff card and start fresh)
