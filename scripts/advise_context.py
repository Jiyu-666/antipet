#!/usr/bin/env python3
"""
Desk Pet Conversation Cost & Context Advisor (PostInvocation Hook + CLI Inspector)

Zero-token inline advisor + Desk Pet live telemetry feeder:
- Reads transcript.jsonl tail + read-only SQLite metadata (<15ms, no tool hooks).
- Emits user-only inline markdown cards (systemMessage="" + metadata.user_markdown)
  so zero tokens are added to model context and prompt cache is never invalidated.
- Pushes compact context/cache/model-tier snapshot to local DeskPet.app (127.0.0.1:47921/advisor).
- Covers:
  1. Context economy thresholds (150K / 200K / 300K)
  2. Idle > 5 min cold-cache miss alerts
  3. Uncompacted btw side-thread turn-1 alerts
  4. Real-time model tier recommendations for the current conversation
  5. Strict per-conversation debouncing/cooldown to prevent nagging
"""

from __future__ import annotations

import argparse
import datetime as dt
import http.client
import json
import os
import re
import sqlite3
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

# Thresholds (grounded in empirical Dec 2026 Antigravity logs)
CTX_TIER_WARN = 150_000
CTX_TIER_HIGH = 200_000
CTX_TIER_CRIT = 300_000
CTX_RESET_AFTER_COMPACT = 100_000

IDLE_COLD_SECONDS = 300  # 5 minutes
COLD_CACHE_MIN_CTX = 100_000
COLD_CACHE_RATE_MAX = 0.70
COLD_NEW_INPUT_MIN = 35_000

BTW_MIN_CTX = 100_000
BTW_CACHE_RATE_MAX = 0.25

MODEL_COOLDOWN_TURNS = 4
TAIL_BYTES = 131_072  # 128 KB tail read of transcript.jsonl

# Heuristic keyword patterns for workload tiering (strictly domain-general, zero project names)
HEAVY_PATTERNS = re.compile(
    r"(贝叶斯|bayesian|mcmc|后验|先验|似然|likelihood|evidence|推导|证明|公式|"
    r"论文|审稿|peer\s*review|theorem|derivation|proof|架构设计|重构|refactor|"
    r"竞态|race\s*condition|死锁|算法设计|收敛|采样|数值模拟|量子|能谱|拟合|"
    r"哈密顿|微扰|偏微分|积分方程|严谨验证|深度分析|全面审计)",
    re.IGNORECASE,
)

TEAMWORK_ORCH_PATTERNS = re.compile(
    r"(/(?:teamwork|swarm|boost|grill-me|plan|goal)\b|"
    r"\bteamwork\b|\bsubagent\b|\borchestrator\b|\bsentinel\b|"
    r"总控|主控|并行调度|多智能体|阶段验收|门禁|盲审|施工蓝图)",
    re.IGNORECASE,
)

RESEARCH_DOMAIN_PATTERNS = re.compile(
    r"(科研|课题|论文|开题|期刊|投稿|实验|仿真|模拟|物理|天文|引力波|脉冲星|"
    r"pta|mcmc|sed|pso|bayes|bayesian|pipeline|超算|slurm|pbs|科学性|"
    r"审稿|消融|benchmark|ablation|hypothesis|置信度|显著性)",
    re.IGNORECASE,
)

ORCHESTRATION_TOOLS = {
    "invoke_subagent",
    "define_subagent",
    "manage_subagents",
    "send_message",
    "run_workflow",
    "swarm",
}

LIGHT_PATTERNS = re.compile(
    r"(查一下|看一下|状态|重命名|移动|目录|格式|翻译|润色|简单问|怎么用|是不是|"
    r"有哪些|列出|清单|帮我找|改个名|改一下文案|关掉|打开|重启|清理|"
    r"check\s+status|rename|move\s+file|translate|format|lookup|list\s+files)",
    re.IGNORECASE,
)

BALANCED_PATTERNS = re.compile(
    r"(写个插件|插件|脚本|代码|实现|修复|bug|报错|调试|debug|测试|单元测试|"
    r"部署|配置|钩子|hook|skill|技能|数据库|sqlite|接口|api|前端|网页|"
    r"分析日志|统计|画图|可视化|总结|梳理|方案|对比)",
    re.IGNORECASE,
)

TIER_RANK = {"light": 1, "balanced": 2, "heavy": 3}

TIER_LABELS = {
    "light": "轻量档（Gemini 4 Carbon / Flash）",
    "balanced": "主力均衡档（Gemini 4 Neon High / Hydrogen High）",
    "heavy": "重型深思档（Gemini 4 Neon XHigh / Hydrogen Extra High）",
}

TIER_SHORT_LABELS = {
    "light": "轻量档",
    "balanced": "主力均衡档",
    "heavy": "重型深思档",
}


def get_app_data_dir() -> Path:
    env_dir = os.environ.get("ANTIGRAVITY_APP_DATA_DIR")
    if env_dir:
        return Path(env_dir)
    return Path.home() / ".gemini" / "antigravity"


def get_plugin_data_dir() -> Path:
    env_dir = os.environ.get("PLUGIN_DATA")
    if env_dir:
        return Path(env_dir)
    return get_app_data_dir() / "plugin_data" / "desk-pet" / "advisor"


def get_deskpet_support_dir() -> Path:
    env_dir = os.environ.get("DESKPET_SUPPORT_DIR")
    if env_dir:
        return Path(env_dir)
    return Path.home() / "Library" / "Application Support" / "DeskPet"


def parse_iso_ts(ts: str | None) -> float | None:
    if not ts:
        return None
    try:
        s = ts.strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return dt.datetime.fromisoformat(s).timestamp()
    except Exception:
        return None


def fmt_k(tokens: int) -> str:
    if tokens >= 1_000_000:
        return f"{tokens / 1_000_000:.2f}M"
    if tokens >= 10_000:
        return f"{tokens / 1000:.0f}K"
    if tokens >= 1000:
        return f"{tokens / 1000:.1f}K"
    return str(tokens)


def classify_model(model_name: str) -> tuple[str, str]:
    """Return (tier, human_label) for a model identifier or display name."""
    raw = (model_name or "").strip()
    low = raw.lower()
    if not low or low == "auto":
        return "balanced", raw or "未知模型"

    # Heavy / extra-high reasoning tiers
    if re.search(r"(?:^|[-_\s(])(xhigh|extra[-_\s]?high|deep[-_\s]?think|opus)(?:$|[-_\s)])", low):
        return "heavy", pretty_model_name(raw)

    # Light / fast tiers (use token boundary so "gemini" never matches "mini"!)
    if re.search(r"(?:^|[-_\s(])(flash|lite|haiku|mini|nano)(?:$|[-_\s)])", low) or (
        re.search(r"(?:^|[-_\s(])carbon(?:$|[-_\s)])", low)
        and not re.search(r"(?:^|[-_\s(])high(?:$|[-_\s)])", low)
    ):
        return "light", pretty_model_name(raw)
    if re.search(r"(?:^|[-_\s(])low(?:$|[-_\s)])", low) and any(
        k in low for k in ("neon", "hydrogen", "carbon")
    ):
        return "light", pretty_model_name(raw)

    # Balanced / high tiers
    return "balanced", pretty_model_name(raw)


def pretty_model_name(raw: str) -> str:
    low = raw.lower().strip()
    mapping = {
        "gemini-4-neon-xhigh": "Gemini 4 Neon (XHigh)",
        "gemini-4-neon-high": "Gemini 4 Neon (High)",
        "gemini-4-neon-medium": "Gemini 4 Neon (Medium)",
        "gemini-4-neon-low": "Gemini 4 Neon (Low)",
        "gemini-4-neon": "Gemini 4 Neon",
        "gemini-4-hydrogen-tiered-xhigh": "Gemini 4 Hydrogen (XHigh)",
        "gemini-4-hydrogen-xhigh": "Gemini 4 Hydrogen (XHigh)",
        "gemini-4-hydrogen-tiered-high": "Gemini 4 Hydrogen (High)",
        "gemini-4-hydrogen-high": "Gemini 4 Hydrogen (High)",
        "gemini-4-hydrogen-medium": "Gemini 4 Hydrogen (Medium)",
        "gemini-4-hydrogen-low": "Gemini 4 Hydrogen (Low)",
        "gemini-4-carbon-high": "Gemini 4 Carbon (High)",
        "gemini-4-carbon-medium": "Gemini 4 Carbon (Medium)",
        "gemini-4-carbon-low": "Gemini 4 Carbon (Low)",
        "gemini-4-carbon": "Gemini 4 Carbon",
        "gemini-3.5-flash-lite": "Gemini 3.5 Flash Lite",
        "gemini-3.8-flash": "Gemini 3.8 Flash",
    }
    return mapping.get(low, raw)


def read_transcript_head(transcript_path: str | Path, max_bytes: int = 16_384) -> list[dict[str, Any]]:
    p = Path(transcript_path)
    if not p.is_file():
        return []
    try:
        with p.open("rb") as f:
            raw = f.read(max_bytes).decode("utf-8", errors="ignore")
    except Exception:
        return []

    records: list[dict[str, Any]] = []
    for line in raw.splitlines():
        line = line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                records.append(obj)
        except Exception:
            continue
    return records


def is_transcript_system_subagent(head_records: list[dict[str, Any]]) -> bool:
    if not head_records:
        return False
    first = head_records[0]
    return first.get("source") == "SYSTEM" or first.get("type") == "SYSTEM_MESSAGE"


def read_transcript_tail(transcript_path: str | Path) -> list[dict[str, Any]]:
    p = Path(transcript_path)
    if not p.is_file():
        return []
    try:
        size = p.stat().st_size
        with p.open("rb") as f:
            if size > TAIL_BYTES:
                f.seek(size - TAIL_BYTES)
                f.readline()  # drop partial first line
            raw = f.read().decode("utf-8", errors="ignore")
    except Exception:
        return []

    records: list[dict[str, Any]] = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if isinstance(obj, dict):
                records.append(obj)
        except Exception:
            continue
    return records


def parse_proto(buf: bytes) -> dict[int, Any]:
    out: dict[int, Any] = {}
    i, n = 0, len(buf)
    while i < n:
        tag, shift = 0, 0
        while i < n:
            b = buf[i]
            i += 1
            tag |= (b & 0x7F) << shift
            if not (b & 0x80):
                break
            shift += 7
        fnum, wtype = tag >> 3, tag & 7
        if wtype == 0:
            v, shift = 0, 0
            while i < n:
                b = buf[i]
                i += 1
                v |= (b & 0x7F) << shift
                if not (b & 0x80):
                    break
                shift += 7
            out[fnum] = v
        elif wtype == 2:
            ln, shift = 0, 0
            while i < n:
                b = buf[i]
                i += 1
                ln |= (b & 0x7F) << shift
                if not (b & 0x80):
                    break
                shift += 7
            out[fnum] = buf[i : i + ln]
            i += ln
        elif wtype == 1:
            out[fnum] = buf[i : i + 8]
            i += 8
        elif wtype == 5:
            out[fnum] = buf[i : i + 4]
            i += 4
        else:
            break
    return out


def inspect_conversation_db(conversation_id: str, app_data_dir: Path) -> dict[str, Any]:
    """Read-only fast inspection of conversation role (main / btw / subagent) & fallback metrics."""
    info: dict[str, Any] = {
        "is_btw": False,
        "is_subagent": False,
        "parent_id": "",
        "title": "",
        "max_ctx": 0,
        "fallback_latest": None,
    }
    if not conversation_id:
        return info

    sum_db = app_data_dir / "conversation_summaries.db"
    if sum_db.is_file():
        try:
            conn = sqlite3.connect(f"file:{sum_db}?mode=ro", uri=True, timeout=0.3)
            row = conn.execute(
                "SELECT agent_name, nesting_depth, parent_conversation_id, title "
                "FROM conversation_summaries WHERE conversation_id = ?",
                (conversation_id,),
            ).fetchone()
            conn.close()
            if row:
                agent_name, nesting_depth, parent_id, title = row
                info["parent_id"] = parent_id or ""
                info["title"] = (title or "").strip()
                if (agent_name and str(agent_name).strip()) or (nesting_depth and int(nesting_depth) > 0):
                    info["is_subagent"] = True
        except Exception:
            pass

    conv_db = app_data_dir / "conversations" / f"{conversation_id}.db"
    if conv_db.is_file():
        try:
            conn = sqlite3.connect(f"file:{conv_db}?mode=ro", uri=True, timeout=0.3)
            tm = conn.execute("SELECT trajectory_type FROM trajectory_meta LIMIT 1").fetchone()
            if tm and tm[0] == 22:
                info["is_btw"] = True
                info["is_subagent"] = False

            row = conn.execute(
                "SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 1"
            ).fetchone()
            conn.close()
            if row:
                idx, data = row
                top = parse_proto(data)
                chat = parse_proto(top.get(1, b""))
                usage = parse_proto(chat.get(4, b""))
                chat_start = parse_proto(chat.get(9, b""))
                ctx_win = parse_proto(chat_start.get(10, b""))
                in_tok = int(usage.get(2, 0))
                out_tok = int(usage.get(3, 0))
                cache_read = int(usage.get(5, 0))
                think_tok = int(usage.get(9, 0))
                max_ctx = int(ctx_win.get(4, 0))
                slug = chat.get(19, b"").decode("utf-8", "ignore") if isinstance(chat.get(19), bytes) else ""
                info["max_ctx"] = max_ctx
                info["fallback_latest"] = {
                    "idx": idx,
                    "model": slug,
                    "input_tokens": in_tok,
                    "cache_read_tokens": cache_read,
                    "output_tokens": out_tok,
                    "think_tokens": think_tok,
                }
        except Exception:
            pass

    return info


def extract_metrics_from_transcript(
    records: list[dict[str, Any]],
    fallback_latest: dict[str, Any] | None,
    hook_model_name: str,
    last_user_input: str,
    head_records: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Extract latest turn stats, idle gap, session role, and workload profile from transcript."""
    last_checkpoint_pos = -1
    for i, r in enumerate(records):
        if r.get("type") == "CHECKPOINT":
            last_checkpoint_pos = i

    post_compact = records[last_checkpoint_pos + 1 :] if last_checkpoint_pos >= 0 else records

    planner_replies = [r for r in post_compact if r.get("type") == "PLANNER_RESPONSE"]
    user_inputs = [r for r in post_compact if r.get("type") == "USER_INPUT"]

    latest_planner = planner_replies[-1] if planner_replies else None
    latest_user = user_inputs[-1] if user_inputs else None

    is_final_reply = True
    if latest_planner is not None:
        is_final_reply = not bool(latest_planner.get("tool_calls"))

    if latest_planner is not None and (
        latest_planner.get("input_tokens") is not None
        or latest_planner.get("cache_read_tokens") is not None
    ):
        in_tok = int(latest_planner.get("input_tokens") or 0)
        cache_read = int(latest_planner.get("cache_read_tokens") or 0)
        out_tok = int(latest_planner.get("output_tokens") or 0)
        model_id = str(latest_planner.get("model") or hook_model_name or "")
        step_index = int(latest_planner.get("step_index") or 0)
    elif fallback_latest is not None:
        in_tok = int(fallback_latest.get("input_tokens") or 0)
        cache_read = int(fallback_latest.get("cache_read_tokens") or 0)
        out_tok = int(fallback_latest.get("output_tokens") or 0)
        model_id = str(hook_model_name or fallback_latest.get("model") or "")
        step_index = int(fallback_latest.get("idx") or 0)
    else:
        in_tok = cache_read = out_tok = step_index = 0
        model_id = str(hook_model_name or "")

    if hook_model_name and hook_model_name.lower() != "auto":
        if not model_id or (
            any(k in hook_model_name.lower() for k in ("xhigh", "high", "medium", "low", "flash", "carbon"))
            and not any(k in model_id.lower() for k in ("xhigh", "high", "medium", "low", "flash", "carbon"))
        ):
            model_id = hook_model_name

    ctx = in_tok + cache_read
    cache_rate = (cache_read / ctx) if ctx > 0 else 0.0

    idle_seconds: float | None = None
    latest_user_step = int(latest_user.get("step_index") or 0) if latest_user else 0
    if latest_user is not None:
        u_ts = parse_iso_ts(latest_user.get("created_at"))
        prev_p_ts = None
        for r in reversed(records):
            if r.get("type") == "PLANNER_RESPONSE" and int(r.get("step_index") or 0) < latest_user_step:
                prev_p_ts = parse_iso_ts(r.get("created_at"))
                break
        if u_ts is not None and prev_p_ts is not None and u_ts >= prev_p_ts:
            idle_seconds = u_ts - prev_p_ts

    turn_first_planner = None
    turn_steps = 0
    for r in post_compact:
        if r.get("type") == "PLANNER_RESPONSE" and int(r.get("step_index") or 0) > latest_user_step:
            turn_steps += 1
            if turn_first_planner is None:
                turn_first_planner = r

    if turn_first_planner is not None:
        first_in = int(turn_first_planner.get("input_tokens") or 0)
        first_cache = int(turn_first_planner.get("cache_read_tokens") or 0)
        first_ctx = first_in + first_cache
        first_cache_rate = (first_cache / first_ctx) if first_ctx > 0 else cache_rate
    else:
        first_in = in_tok
        first_cache = cache_read
        first_ctx = ctx
        first_cache_rate = cache_rate

    recent_prompts = [str(u.get("content") or "") for u in user_inputs[-3:]]
    if last_user_input and (not recent_prompts or last_user_input != recent_prompts[-1]):
        recent_prompts.append(last_user_input)

    head_prompts = [
        str(r.get("content") or "")
        for r in (head_records or [])
        if r.get("type") == "USER_INPUT"
    ]
    all_tail_prompts = [str(r.get("content") or "") for r in records if r.get("type") == "USER_INPUT"]
    session_prompts = head_prompts[:2] + all_tail_prompts
    if last_user_input and (not session_prompts or last_user_input != session_prompts[-1]):
        session_prompts.append(last_user_input)

    used_orchestration_tools = False
    for r in post_compact:
        if r.get("type") != "PLANNER_RESPONSE":
            continue
        for tc in r.get("tool_calls") or []:
            name = str((tc or {}).get("name") or "").split(":")[-1].strip().lower()
            if name in ORCHESTRATION_TOOLS:
                used_orchestration_tools = True
                break
        if used_orchestration_tools:
            break

    recent_outs = [int(p.get("output_tokens") or 0) for p in planner_replies[-5:]]
    avg_out = sum(recent_outs) / len(recent_outs) if recent_outs else float(out_tok)

    return {
        "is_final_reply": is_final_reply,
        "step_index": step_index,
        "user_turn_count": len(user_inputs),
        "latest_user_step": latest_user_step,
        "turn_steps": turn_steps,
        "model_id": model_id,
        "ctx": ctx,
        "in_tok": in_tok,
        "cache_read": cache_read,
        "cache_rate": cache_rate,
        "out_tok": out_tok,
        "first_ctx": first_ctx,
        "first_in": first_in,
        "first_cache_rate": first_cache_rate,
        "idle_seconds": idle_seconds,
        "recent_prompts": recent_prompts[-3:],
        "session_prompts": session_prompts,
        "used_orchestration_tools": used_orchestration_tools,
        "avg_out": avg_out,
        "has_checkpoint": last_checkpoint_pos >= 0,
    }


def recommend_model_tier(
    metrics: dict[str, Any],
    is_btw: bool,
    conv_info: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Recommend light / balanced / heavy tier respecting teamwork controllers & research sessions."""
    current_tier, current_label = classify_model(metrics["model_id"])
    recent_text = "\n".join(metrics.get("recent_prompts") or [])
    session_list = metrics.get("session_prompts") or metrics.get("recent_prompts") or []
    conv_title = str((conv_info or {}).get("title") or "")
    session_text = "\n".join([conv_title] + list(session_list))

    heavy_recent = len(HEAVY_PATTERNS.findall(recent_text))
    heavy_session = len(HEAVY_PATTERNS.findall(session_text))
    balanced_hits = len(BALANCED_PATTERNS.findall(recent_text))
    light_hits = len(LIGHT_PATTERNS.findall(recent_text))

    is_orchestrator = (not is_btw) and (
        bool(metrics.get("used_orchestration_tools"))
        or bool(TEAMWORK_ORCH_PATTERNS.search(session_text))
    )
    is_research = bool(RESEARCH_DOMAIN_PATTERNS.search(session_text)) or (heavy_session >= 2)

    ctx = metrics["ctx"]
    turn_steps = metrics["turn_steps"]
    avg_out = metrics["avg_out"]
    prompt_len = sum(len(p.strip()) for p in (metrics.get("recent_prompts") or []))

    if is_orchestrator:
        if is_research or heavy_recent >= 1 or heavy_session >= 1:
            rec_tier = "heavy"
            reason = "科研多智能体主控对话需要全局拆解、科学门禁与仲裁验收，必须保留重型深思档位，不可切轻量模型"
        else:
            rec_tier = "balanced"
            reason = "当前是多智能体主控协调会话，建议至少保持主力均衡档，避免降为轻量档导致调度失真"
    elif heavy_recent >= 1 and (heavy_recent >= 2 or avg_out >= 1500 or turn_steps >= 4 or prompt_len >= 120):
        rec_tier = "heavy"
        reason = "近期涉及复杂推导、论文/公式分析或深层架构设计，适合保留高阶推理档位"
    elif is_research and not is_btw:
        if heavy_recent >= 1 or heavy_session >= 2 or turn_steps >= 3 or avg_out >= 1000:
            rec_tier = "heavy"
            reason = "当前属于科研分析与推演主线，即使本轮追问较短也建议保留重型深思档，确保科学严谨性"
        else:
            rec_tier = "balanced"
            reason = "科研主线对话建议至少使用主力均衡档，不建议切为轻量档"
    elif is_btw and heavy_recent == 0 and turn_steps <= 3 and avg_out < 1200 and balanced_hits == 0:
        rec_tier = "light"
        reason = "当前是 btw 临时支线问答且未涉及重型推导，轻量档足够且省额度"
    elif balanced_hits >= 1 or turn_steps >= 3 or avg_out >= 900:
        rec_tier = "balanced"
        reason = "近期以常规开发、排障、脚本/插件编写或常规分析为主，主力均衡档性价比最高"
    elif not is_research and (light_hits >= 1 or (prompt_len <= 100 and turn_steps <= 2 and avg_out < 700)):
        rec_tier = "light"
        reason = "近期偏向轻量查询、状态核查、短问答或小改配置，用轻量档最快也最省额度"
    else:
        rec_tier = "balanced"
        reason = "常规多轮对话与综合处理，建议主力均衡档；遇到难啃的推导再临时切高档"

    high_ctx_xhigh_warning = False
    if current_tier == "heavy" and ctx >= CTX_TIER_HIGH:
        high_ctx_xhigh_warning = True
        if rec_tier == "heavy":
            reason += "；但当前上下文已过 200K，建议先压缩后再继续重度推理，避免高倍率烧额度"

    diff = TIER_RANK[current_tier] - TIER_RANK[rec_tier]
    return {
        "current_tier": current_tier,
        "current_label": current_label,
        "rec_tier": rec_tier,
        "rec_label": TIER_LABELS[rec_tier],
        "rec_short_label": TIER_SHORT_LABELS[rec_tier],
        "diff": diff,
        "reason": reason,
        "high_ctx_xhigh_warning": high_ctx_xhigh_warning,
        "is_orchestrator": is_orchestrator,
        "is_research": is_research,
    }


def load_state(state_path: Path) -> dict[str, Any]:
    if not state_path.is_file():
        return {}
    try:
        return json.loads(state_path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_state(state_path: Path, state: dict[str, Any]) -> None:
    try:
        state_path.parent.mkdir(parents=True, exist_ok=True)
        state_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        files = sorted(state_path.parent.glob("*.json"), key=lambda p: p.stat().st_mtime)
        if len(files) > 200:
            for old in files[: len(files) - 180]:
                try:
                    old.unlink()
                except Exception:
                    pass
    except Exception:
        pass


def evaluate_advice(
    metrics: dict[str, Any],
    conv_info: dict[str, Any],
    state: dict[str, Any],
    force_report: bool = False,
) -> tuple[str | None, dict[str, Any], list[str]]:
    """Evaluate all rules, update state, and return (markdown_or_None, new_state, trigger_tags)."""
    new_state = dict(state)
    triggers: list[str] = []
    bullets: list[str] = []

    ctx = metrics["ctx"]
    first_ctx = metrics["first_ctx"]
    first_in = metrics["first_in"]
    first_cache_rate = metrics["first_cache_rate"]
    idle_sec = metrics["idle_seconds"]
    user_turns = metrics["user_turn_count"]
    latest_user_step = metrics["latest_user_step"]
    is_btw = conv_info["is_btw"]
    max_ctx = conv_info["max_ctx"]

    model_rec = recommend_model_tier(metrics, is_btw=is_btw, conv_info=conv_info)

    prev_ctx_tier = int(new_state.get("warned_ctx_tier") or 0)
    if ctx > 0 and ctx < CTX_RESET_AFTER_COMPACT and prev_ctx_tier > 0:
        prev_ctx_tier = 0
        new_state["warned_ctx_tier"] = 0

    cur_ctx_tier = 0
    if ctx >= CTX_TIER_CRIT:
        cur_ctx_tier = 300
    elif ctx >= CTX_TIER_HIGH:
        cur_ctx_tier = 200
    elif ctx >= CTX_TIER_WARN:
        cur_ctx_tier = 150

    if cur_ctx_tier > prev_ctx_tier:
        triggers.append(f"ctx_{cur_ctx_tier}")
        new_state["warned_ctx_tier"] = cur_ctx_tier
        ring_note = ""
        if max_ctx >= 400_000:
            pct = round(ctx / max_ctx * 100)
            ring_note = f"（底栏按 {fmt_k(max_ctx)} 上限算仅占 {pct}%，容易误判为很宽裕）"
        if cur_ctx_tier == 300:
            bullets.append(
                f"上下文已达 {fmt_k(ctx)}{ring_note}，进入重度高耗区间。强烈建议先说「生成交接卡」，把 30 行摘要带去新对话继续，别再硬叠历史。"
            )
        elif cur_ctx_tier == 200:
            bullets.append(
                f"上下文已跨过 200K 高耗分界线（当前 {fmt_k(ctx)}）{ring_note}。建议下一轮前先执行 /compact 压缩，或直接让我生成 30 行交接卡新开对话。"
            )
        else:
            bullets.append(
                f"上下文已达 {fmt_k(ctx)}，接近 200K 高耗分界线。如果接下来还要多轮深聊，建议提前找个节点做一次 /compact。"
            )

    last_cold_step = int(new_state.get("last_cold_warn_step") or -1)
    if (
        idle_sec is not None
        and idle_sec >= IDLE_COLD_SECONDS
        and first_ctx >= COLD_CACHE_MIN_CTX
        and (first_cache_rate < COLD_CACHE_RATE_MAX or first_in >= COLD_NEW_INPUT_MIN)
        and latest_user_step != last_cold_step
    ):
        triggers.append("idle_cold_cache")
        new_state["last_cold_warn_step"] = latest_user_step
        mins = idle_sec / 60.0
        bullets.append(
            f"距上次回复间隔了 {mins:.1f} 分钟，本轮首步缓存命中率降到 {first_cache_rate * 100:.0f}%（冷重算了 {fmt_k(first_in)} 输入）。如果接下来还会离开超 5 分钟，建议先 /compact 或带交接卡换新对话。"
        )

    if (
        is_btw
        and not new_state.get("btw_warned")
        and first_ctx >= BTW_MIN_CTX
        and first_cache_rate <= BTW_CACHE_RATE_MAX
    ):
        triggers.append("btw_uncompacted")
        new_state["btw_warned"] = True
        bullets.append(
            f"这条 btw 支线继承了父对话未压缩上下文，首轮冷读了 {fmt_k(first_ctx)}（缓存命中 {first_cache_rate * 100:.0f}%）。下次从大对话切支线前，建议先在主对话 /compact，或把交接卡 @ 引用到新对话里。"
        )

    over_streak = int(new_state.get("over_tier_streak") or 0)
    if model_rec["diff"] > 0:
        over_streak += 1
    else:
        over_streak = 0
    new_state["over_tier_streak"] = over_streak

    last_model_warn_turn = int(new_state.get("last_model_warn_turn") or -99)
    turns_since_model_warn = user_turns - last_model_warn_turn

    should_trigger_model = False
    if turns_since_model_warn >= MODEL_COOLDOWN_TURNS:
        if model_rec["high_ctx_xhigh_warning"] and model_rec["diff"] >= 0:
            should_trigger_model = True
        elif model_rec["diff"] >= 2 and over_streak >= 1:
            should_trigger_model = True
        elif model_rec["diff"] <= -2 and user_turns >= 2:
            should_trigger_model = True

    if should_trigger_model:
        triggers.append("model_tier")
        new_state["last_model_warn_turn"] = user_turns

    if not triggers and not force_report:
        return None, new_state, []

    lines: list[str] = []
    if force_report:
        lines.append("**对话健康度与模型档位体检**")
        lines.append("")
        lines.append(
            f"- **当前状态**：上下文 {fmt_k(ctx)}，本轮首步缓存命中 {first_cache_rate * 100:.0f}%，压缩后已聊 {user_turns} 轮"
            + ("（btw 支线对话）" if is_btw else "")
            + "。"
        )
    else:
        lines.append("**对话额度与操作建议**")
        lines.append("")

    for b in bullets:
        lines.append(f"- **状态提示**：{b}")

    if model_rec["diff"] == 0:
        tier_line = (
            f"- **建议模型档位**：继续保持 {model_rec['rec_label']}（当前 {model_rec['current_label']} 匹配良好）——{model_rec['reason']}。"
        )
    elif model_rec["diff"] > 0:
        tier_line = (
            f"- **建议模型档位**：当前是 {model_rec['current_label']}，本对话建议切到 {model_rec['rec_label']}——{model_rec['reason']}。"
        )
    else:
        tier_line = (
            f"- **建议模型档位**：当前是 {model_rec['current_label']}，如觉得推理吃力可升到 {model_rec['rec_label']}——{model_rec['reason']}。"
        )
    lines.append(tier_line)

    if cur_ctx_tier >= 200 or "idle_cold_cache" in triggers or "btw_uncompacted" in triggers:
        lines.append(
            "- **快捷操作**：直接回复「生成交接卡」，我会自动提炼 30 行核心进度文件，方便你带去新对话零负担续聊。"
        )

    return "\n".join(lines), new_state, triggers


def build_pet_snapshot(
    conv_id: str,
    metrics: dict[str, Any],
    conv_info: dict[str, Any],
    model_rec: dict[str, Any],
    triggers: list[str],
) -> dict[str, Any]:
    """Build compact live telemetry payload for DeskPet.app /advisor endpoint (zero backticks)."""
    ctx = int(metrics.get("ctx") or 0)
    first_ctx = int(metrics.get("first_ctx") or 0)
    first_in = int(metrics.get("first_in") or 0)
    first_cache_rate = float(metrics.get("first_cache_rate") or 0.0)
    idle_sec = metrics.get("idle_seconds")
    is_btw = bool(conv_info.get("is_btw"))
    diff = int(model_rec.get("diff") or 0)
    rec_short = str(model_rec.get("rec_short_label") or TIER_SHORT_LABELS.get(model_rec.get("rec_tier", "balanced"), "主力均衡档"))
    cur_label = str(model_rec.get("current_label") or "当前模型")

    cold_hit = (
        idle_sec is not None
        and idle_sec >= IDLE_COLD_SECONDS
        and first_ctx >= COLD_CACHE_MIN_CTX
        and (first_cache_rate < COLD_CACHE_RATE_MAX or first_in >= COLD_NEW_INPUT_MIN)
    )
    btw_cold = is_btw and first_ctx >= BTW_MIN_CTX and first_cache_rate <= BTW_CACHE_RATE_MAX

    if ctx >= CTX_TIER_CRIT:
        severity = "crit"
        summary_tip = f"上下文 {fmt_k(ctx)} 进入重度区 · 建议立即生成交接卡换新对话"
    elif ctx >= CTX_TIER_HIGH:
        severity = "warn"
        if model_rec.get("high_ctx_xhigh_warning"):
            summary_tip = f"已过 200K 且开高档推理 · 建议先 /compact 或生成交接卡"
        else:
            summary_tip = f"上下文已过 200K（{fmt_k(ctx)}）· 建议 /compact 或生成交接卡"
    elif cold_hit or "idle_cold_cache" in triggers:
        severity = "warn"
        summary_tip = f"闲置后缓存命中 {first_cache_rate * 100:.0f}% · 建议 /compact 止损"
    elif btw_cold or "btw_uncompacted" in triggers:
        severity = "warn"
        summary_tip = f"BTW 冷读 {fmt_k(first_ctx)} · 主对话先 /compact 更省额度"
    elif diff >= 2:
        severity = "warn"
        summary_tip = f"当前 {cur_label} 偏高 · 建议切 {rec_short} 省额度"
    elif ctx >= CTX_TIER_WARN:
        severity = "info"
        summary_tip = f"上下文 {fmt_k(ctx)} 接近 200K · 可找节点做 /compact"
    elif diff <= -2:
        severity = "info"
        summary_tip = f"任务偏复杂 · 吃力时可升 {rec_short}"
    else:
        severity = "ok"
        summary_tip = ""

    return {
        "conversationId": conv_id,
        "isBtw": is_btw,
        "ctxTokens": ctx,
        "maxCtxTokens": int(conv_info.get("max_ctx") or 0),
        "cacheRate": round(float(metrics.get("cache_rate") or 0.0), 3),
        "firstCacheRate": round(first_cache_rate, 3),
        "userTurns": int(metrics.get("user_turn_count") or 0),
        "currentModel": cur_label,
        "currentTier": str(model_rec.get("current_tier") or "balanced"),
        "recTier": str(model_rec.get("rec_tier") or "balanced"),
        "recLabel": rec_short,
        "tierDiff": diff,
        "triggers": triggers,
        "severity": severity,
        "summaryTip": summary_tip,
    }


def push_to_deskpet(payload: dict[str, Any], timeout_sec: float = 0.15) -> bool:
    if os.environ.get("ADVISOR_DISABLE_PET_PUSH") == "1":
        return False
    support_dir = get_deskpet_support_dir()
    port = 47921
    try:
        cfg_path = support_dir / "config.json"
        if cfg_path.is_file():
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            p = int(cfg.get("port") or 47921)
            if 1024 < p < 65535:
                port = p
    except Exception:
        pass

    token = ""
    try:
        tok_path = support_dir / "bridge-token"
        if tok_path.is_file():
            token = tok_path.read_text(encoding="utf-8").strip()
    except Exception:
        pass

    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json; charset=utf-8"}
    if token:
        headers["X-DeskPet-Token"] = token

    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/advisor",
        data=body,
        headers=headers,
        method="POST",
    )
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=timeout_sec) as resp:
            return 200 <= getattr(resp, "status", 0) < 300
    except Exception:
        return False


def push_to_ghost_hub(payload: dict[str, Any], timeout_sec: float = 0.22) -> bool:
    override = os.environ.get("ANTIPET_SUPPORT_DIR")
    support_dir = Path(override) if override else get_deskpet_support_dir()
    try:
        cfg = json.loads((support_dir / "composer-ghosts.json").read_text(encoding="utf-8"))
        if cfg.get("enabled") is not True or cfg.get("mode") != "live":
            return False
        port = cfg.get("port", 47922)
        token = (support_dir / "hub-control-token").read_text(encoding="utf-8").strip()
        if type(port) is not int or not 1025 <= port <= 65535 or not re.fullmatch(r"[0-9a-f]{48}", token):
            return False
        try:
            desktop_port = int(json.loads((support_dir / "config.json").read_text(encoding="utf-8")).get("port", 47921))
        except (OSError, ValueError, TypeError, AttributeError):
            desktop_port = 47921
        if port == (desktop_port if 1025 <= desktop_port <= 65535 else 47921):
            return False
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=min(timeout_sec, 0.045))
        try:
            conn.request("GET", "/health")
            with conn.getresponse() as resp:
                if not 200 <= resp.status < 300:
                    return False
                health = resp.read(4097)
                if len(health) > 4096 or json.loads(health).get("service") != "antipet-ghost-hub":
                    return False
            conn.timeout = timeout_sec
            if conn.sock is not None:
                conn.sock.settimeout(timeout_sec)
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            conn.request("POST", "/advisor", body, {
                "Content-Type": "application/json; charset=utf-8",
                "X-Antipet-Token": token,
            })
            with conn.getresponse() as resp:
                return 200 <= resp.status < 300
        finally:
            conn.close()
    except (OSError, ValueError, AttributeError, http.client.HTTPException):
        return False


def log_event(plugin_data_dir: Path, payload: dict[str, Any]) -> None:
    try:
        plugin_data_dir.mkdir(parents=True, exist_ok=True)
        log_path = plugin_data_dir / "advisor.jsonl"
        with log_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(payload, ensure_ascii=False) + "\n")
    except Exception:
        pass


def run_hook() -> None:
    raw = sys.stdin.read()
    if not raw.strip():
        print("{}")
        return
    try:
        event = json.loads(raw)
    except Exception:
        print("{}")
        return

    conv_id = str(event.get("conversationId") or "")
    transcript_path = str(event.get("transcriptPath") or "")
    hook_model_name = str(event.get("modelName") or "")
    last_user_input = str(event.get("lastUserInput") or "")

    app_data_dir = get_app_data_dir()
    plugin_data_dir = get_plugin_data_dir()

    conv_info = inspect_conversation_db(conv_id, app_data_dir)
    head_records = read_transcript_head(transcript_path) if transcript_path else []
    if is_transcript_system_subagent(head_records) and not conv_info["is_btw"]:
        conv_info["is_subagent"] = True
    allow_subagent = os.environ.get("ADVISOR_ALLOW_SUBAGENT") == "1"
    if conv_info["is_subagent"] and not allow_subagent:
        print("{}")
        return

    records = read_transcript_tail(transcript_path) if transcript_path else []
    metrics = extract_metrics_from_transcript(
        records=records,
        fallback_latest=conv_info["fallback_latest"],
        hook_model_name=hook_model_name,
        last_user_input=last_user_input,
        head_records=head_records,
    )

    state_path = plugin_data_dir / "state" / f"{conv_id or 'unknown'}.json"
    state = load_state(state_path)
    force_report = os.environ.get("ADVISOR_FORCE_REPORT") == "1"

    model_rec = recommend_model_tier(metrics, is_btw=conv_info["is_btw"], conv_info=conv_info)

    step = metrics["step_index"]
    last_step = int(state.get("last_step_index") or -1)
    md = None
    triggers = state.get("last_advice_triggers", []) if step == last_step else []
    destinations = (("last_pushed_step", push_to_deskpet), ("last_pushed_hub_step", push_to_ghost_hub))
    if force_report or (metrics["is_final_reply"] and (step <= 0 or step != last_step)):
        md, state, triggers = evaluate_advice(
            metrics=metrics, conv_info=conv_info, state=state, force_report=force_report,
        )
        state["last_step_index"] = step
        state["last_advice_triggers"] = triggers
        state["updated_at"] = int(time.time())
        if triggers:
            # A final advisor note supersedes the preliminary payload for the same step.
            for key, _ in destinations:
                if state.get(key) == step:
                    state.pop(key)

    if conv_id and metrics["ctx"] > 0:
        snap_payload = build_pet_snapshot(conv_id, metrics, conv_info, model_rec, triggers=triggers)
        snap_payload["updatedAtMs"] = time.time_ns() // 1_000_000
        for key, push in destinations:
            if (state.get(key) != step or force_report) and push(snap_payload):
                state[key] = step
    save_state(state_path, state)

    if not md:
        print("{}")
        return

    log_event(
        plugin_data_dir,
        {
            "ts": dt.datetime.now(dt.timezone.utc).isoformat(),
            "conversationId": conv_id,
            "triggers": triggers,
            "ctx": metrics["ctx"],
            "model": metrics["model_id"],
            "is_btw": conv_info["is_btw"],
        },
    )

    output = {
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": "",
                    "metadata": {
                        "user_markdown": md,
                    },
                }
            }
        ]
    }
    print(json.dumps(output, ensure_ascii=False))


def run_cli_inspect(conv_id: str, as_json: bool) -> None:
    app_data_dir = get_app_data_dir()
    transcript_path = app_data_dir / "brain" / conv_id / ".system_generated" / "logs" / "transcript.jsonl"
    conv_info = inspect_conversation_db(conv_id, app_data_dir)
    head_records = read_transcript_head(transcript_path)
    if is_transcript_system_subagent(head_records) and not conv_info["is_btw"]:
        conv_info["is_subagent"] = True
    records = read_transcript_tail(transcript_path)
    metrics = extract_metrics_from_transcript(
        records=records,
        fallback_latest=conv_info["fallback_latest"],
        hook_model_name="",
        last_user_input="",
        head_records=head_records,
    )
    model_rec = recommend_model_tier(metrics, is_btw=conv_info["is_btw"], conv_info=conv_info)
    md, _, triggers = evaluate_advice(metrics, conv_info, state={}, force_report=True)
    if as_json:
        print(
            json.dumps(
                {
                    "conversationId": conv_id,
                    "conv_info": {k: v for k, v in conv_info.items() if k != "fallback_latest"},
                    "metrics": {k: v for k, v in metrics.items() if k != "recent_prompts"},
                    "model_recommendation": model_rec,
                    "pet_snapshot": build_pet_snapshot(conv_id, metrics, conv_info, model_rec, triggers),
                    "triggers": triggers,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    else:
        print(md or "暂无数据")


def main() -> None:
    if len(sys.argv) > 1:
        parser = argparse.ArgumentParser(description="Desk Pet Conversation Cost Advisor CLI / Hook")
        parser.add_argument("--inspect", metavar="CONVERSATION_ID", help="Inspect a conversation on demand")
        parser.add_argument("--json", action="store_true", help="Output structured JSON for --inspect")
        args = parser.parse_args()
        if args.inspect:
            run_cli_inspect(args.inspect, args.json)
            return
    run_hook()


if __name__ == "__main__":
    main()
