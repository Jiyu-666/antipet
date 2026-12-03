#!/usr/bin/env python3
"""Unit tests for Desk Pet integrated Conversation Cost & Context Advisor."""

from __future__ import annotations

import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPT_DIR))

import advise_context as ac  # noqa: E402


class TestConversationCostAdvisor(unittest.TestCase):
    def make_metrics(self, **overrides):
        base = {
            "is_final_reply": True,
            "step_index": 20,
            "user_turn_count": 3,
            "latest_user_step": 18,
            "turn_steps": 2,
            "model_id": "gemini-4-neon-high",
            "ctx": 80_000,
            "in_tok": 2_000,
            "cache_read": 78_000,
            "cache_rate": 0.975,
            "out_tok": 600,
            "first_ctx": 80_000,
            "first_in": 2_000,
            "first_cache_rate": 0.975,
            "idle_seconds": 45.0,
            "recent_prompts": ["帮我写个脚本调试一下接口"],
            "avg_out": 600.0,
            "has_checkpoint": False,
        }
        base.update(overrides)
        return base

    def make_conv_info(self, **overrides):
        base = {
            "is_btw": False,
            "is_subagent": False,
            "parent_id": "",
            "max_ctx": 512_000,
            "fallback_latest": None,
        }
        base.update(overrides)
        return base

    def test_classify_model_boundaries(self):
        self.assertEqual(ac.classify_model("gemini-4-neon-xhigh")[0], "heavy")
        self.assertEqual(ac.classify_model("gemini-4-hydrogen-tiered-xhigh")[0], "heavy")
        self.assertEqual(ac.classify_model("gemini-4-neon-high")[0], "balanced")
        self.assertEqual(ac.classify_model("gemini-4-hydrogen-tiered-high")[0], "balanced")
        self.assertEqual(ac.classify_model("gemini-4-carbon-high")[0], "balanced")
        self.assertEqual(ac.classify_model("gemini-4-carbon")[0], "light")
        self.assertEqual(ac.classify_model("gemini-4-neon-low")[0], "light")
        self.assertEqual(ac.classify_model("gemini-3.5-flash-lite")[0], "light")
        self.assertEqual(ac.classify_model("gpt-5-mini")[0], "light")

    def test_normal_low_ctx_balanced_no_spam(self):
        md, state, triggers = ac.evaluate_advice(
            self.make_metrics(), self.make_conv_info(), {}
        )
        self.assertIsNone(md)
        self.assertEqual(triggers, [])

    def test_ctx_tier_progression_and_compact_reset(self):
        state = {}
        md, state, triggers = ac.evaluate_advice(
            self.make_metrics(ctx=155_000), self.make_conv_info(), state
        )
        self.assertIn("ctx_150", triggers)
        self.assertIn("155K", md)
        self.assertIn("建议模型档位", md)

        md2, state, triggers2 = ac.evaluate_advice(
            self.make_metrics(ctx=175_000, user_turn_count=4), self.make_conv_info(), state
        )
        self.assertIsNone(md2)
        self.assertEqual(triggers2, [])

        md3, state, triggers3 = ac.evaluate_advice(
            self.make_metrics(ctx=210_000, user_turn_count=5), self.make_conv_info(), state
        )
        self.assertIn("ctx_200", triggers3)
        self.assertIn("512K", md3)
        self.assertIn("生成交接卡", md3)

        md4, state, triggers4 = ac.evaluate_advice(
            self.make_metrics(ctx=312_000, user_turn_count=6), self.make_conv_info(), state
        )
        self.assertIn("ctx_300", triggers4)
        self.assertIn("312K", md4)

        md5, state, triggers5 = ac.evaluate_advice(
            self.make_metrics(ctx=55_000, user_turn_count=7), self.make_conv_info(), state
        )
        self.assertIsNone(md5)
        self.assertEqual(state["warned_ctx_tier"], 0)

    def test_idle_5min_cold_cache_miss(self):
        md, state, triggers = ac.evaluate_advice(
            self.make_metrics(
                ctx=140_000,
                first_ctx=140_000,
                first_in=95_000,
                first_cache_rate=0.32,
                idle_seconds=420.0,
            ),
            self.make_conv_info(),
            {},
        )
        self.assertIn("idle_cold_cache", triggers)
        self.assertIn("7.0 分钟", md)
        self.assertIn("32%", md)

        md2, state, triggers2 = ac.evaluate_advice(
            self.make_metrics(
                ctx=142_000,
                first_ctx=140_000,
                first_in=95_000,
                first_cache_rate=0.32,
                idle_seconds=420.0,
            ),
            self.make_conv_info(),
            state,
        )
        self.assertIsNone(md2)

    def test_btw_uncompacted_turn1_alert_once(self):
        md, state, triggers = ac.evaluate_advice(
            self.make_metrics(
                ctx=185_000,
                first_ctx=185_000,
                first_in=185_000,
                first_cache_rate=0.0,
                recent_prompts=["顺便查一下这个参数是什么意思"],
            ),
            self.make_conv_info(is_btw=True),
            {},
        )
        self.assertIn("btw_uncompacted", triggers)
        self.assertIn("btw 支线", md)
        self.assertIn("轻量档", md)
        self.assertTrue(state["btw_warned"])

        md2, state, triggers2 = ac.evaluate_advice(
            self.make_metrics(
                ctx=190_000,
                first_ctx=190_000,
                first_in=190_000,
                first_cache_rate=0.0,
                user_turn_count=4,
            ),
            self.make_conv_info(is_btw=True),
            state,
        )
        self.assertNotIn("btw_uncompacted", triggers2)

    def test_model_tier_over_provisioned_xhigh_on_light_and_balanced(self):
        md, state, triggers = ac.evaluate_advice(
            self.make_metrics(
                model_id="gemini-4-neon-xhigh",
                ctx=40_000,
                recent_prompts=["查一下这个目录状态"],
                avg_out=300.0,
                turn_steps=1,
            ),
            self.make_conv_info(),
            {},
        )
        self.assertIn("model_tier", triggers)
        self.assertIn("轻量档", md)

        md2, state, triggers2 = ac.evaluate_advice(
            self.make_metrics(
                model_id="gemini-4-neon-xhigh",
                ctx=45_000,
                user_turn_count=4,
                recent_prompts=["查一下状态"],
                avg_out=300.0,
                turn_steps=1,
            ),
            self.make_conv_info(),
            state,
        )
        self.assertIsNone(md2)

    def test_model_tier_heavy_derivation_keeps_xhigh(self):
        rec = ac.recommend_model_tier(
            self.make_metrics(
                model_id="gemini-4-neon-xhigh",
                ctx=90_000,
                recent_prompts=["请严格推导贝叶斯 MCMC 后验似然与偏微分数值收敛公式"],
                avg_out=2200.0,
                turn_steps=5,
            ),
            is_btw=False,
        )
        self.assertEqual(rec["rec_tier"], "heavy")
        self.assertEqual(rec["diff"], 0)

    def test_zero_backticks_in_rendered_cards_and_pet_snapshot(self):
        metrics = self.make_metrics(
            model_id="gemini-4-neon-xhigh",
            ctx=250_000,
            first_ctx=250_000,
            first_in=190_000,
            first_cache_rate=0.24,
            idle_seconds=500.0,
            recent_prompts=["帮我改一下这个配置文件并查状态"],
        )
        conv_info = self.make_conv_info(is_btw=True)
        md, _, triggers = ac.evaluate_advice(metrics, conv_info, {})
        self.assertIsNotNone(md)
        self.assertNotIn("`", md)

        rec = ac.recommend_model_tier(metrics, is_btw=True)
        snap = ac.build_pet_snapshot("cid-1", metrics, conv_info, rec, triggers)
        self.assertEqual(snap["severity"], "warn")
        self.assertIn("200K", snap["summaryTip"])
        self.assertNotIn("`", snap["summaryTip"])

    def test_hook_stdin_end_to_end_and_pet_push(self):
        received: list[tuple[str, dict]] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length).decode("utf-8")
                received.append((self.headers.get("X-DeskPet-Token", ""), json.loads(raw)))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

            def log_message(self, format, *args):
                return

        srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()

        try:
            with tempfile.TemporaryDirectory() as tmp:
                tmp_path = Path(tmp)
                support_dir = tmp_path / "support"
                support_dir.mkdir(parents=True)
                (support_dir / "config.json").write_text(json.dumps({"port": port}), encoding="utf-8")
                (support_dir / "bridge-token").write_text("test-token-1234567890", encoding="utf-8")

                tpath = tmp_path / "transcript.jsonl"
                lines = [
                    {
                        "step_index": 1,
                        "source": "USER_EXPLICIT",
                        "type": "USER_INPUT",
                        "created_at": "2026-12-02T01:00:00Z",
                        "content": "查一下状态",
                    },
                    {
                        "step_index": 2,
                        "source": "MODEL",
                        "type": "PLANNER_RESPONSE",
                        "created_at": "2026-12-02T01:00:05Z",
                        "model": "gemini-4-neon-xhigh",
                        "input_tokens": 3000,
                        "cache_read_tokens": 180000,
                        "output_tokens": 400,
                    },
                    {
                        "step_index": 3,
                        "source": "USER_EXPLICIT",
                        "type": "USER_INPUT",
                        "created_at": "2026-12-02T01:08:00Z",
                        "content": "顺便再看一下文件清单",
                    },
                    {
                        "step_index": 4,
                        "source": "MODEL",
                        "type": "PLANNER_RESPONSE",
                        "created_at": "2026-12-02T01:08:04Z",
                        "model": "gemini-4-neon-xhigh",
                        "input_tokens": 120000,
                        "cache_read_tokens": 90000,
                        "output_tokens": 350,
                        "content": "好的",
                    },
                ]
                tpath.write_text("\n".join(json.dumps(x) for x in lines), encoding="utf-8")

                env = os.environ.copy()
                env["PLUGIN_DATA"] = str(tmp_path / "pdata")
                env["DESKPET_SUPPORT_DIR"] = str(support_dir)
                payload = {
                    "conversationId": "00000000-0000-0000-0000-000000000099",
                    "transcriptPath": str(tpath),
                    "modelName": "gemini-4-neon-xhigh",
                    "lastUserInput": "顺便再看一下文件清单",
                }
                proc = subprocess.run(
                    [sys.executable, str(SCRIPT_DIR / "advise_context.py")],
                    input=json.dumps(payload),
                    text=True,
                    capture_output=True,
                    env=env,
                    check=True,
                )
                out = json.loads(proc.stdout)
                steps = out.get("injectSteps", [])
                self.assertEqual(len(steps), 1)
                sm = steps[0]["systemMessage"]
                self.assertEqual(sm["systemMessage"], "")
                md = sm["metadata"]["user_markdown"]
                self.assertIn("210K", md)
                self.assertIn("7.9 分钟", md)
                self.assertIn("轻量档", md)
                self.assertNotIn("`", md)

                self.assertGreaterEqual(len(received), 1)
                tok, pet_payload = received[-1]
                self.assertEqual(tok, "test-token-1234567890")
                self.assertEqual(pet_payload["ctxTokens"], 210_000)
                self.assertEqual(pet_payload["recTier"], "light")
                self.assertEqual(pet_payload["severity"], "warn")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_teamwork_research_orchestrator_never_recommends_light(self):
        head = [
            {
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "content": "/teamwork 请对超算上的 MCMC 贝叶斯脉冲星计时阵列管线做并发重构与盲审验证",
            }
        ]
        tail = [
            {
                "step_index": 18,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "created_at": "2026-12-03T01:00:00Z",
                "content": "同意",
            },
            {
                "step_index": 19,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-03T01:00:05Z",
                "model": "gemini-4-neon-xhigh",
                "input_tokens": 3000,
                "cache_read_tokens": 90000,
                "output_tokens": 300,
                "tool_calls": [{"name": "send_message"}],
            },
            {
                "step_index": 20,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "created_at": "2026-12-03T01:02:00Z",
                "content": "查一下状态",
            },
            {
                "step_index": 21,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-03T01:02:04Z",
                "model": "gemini-4-neon-xhigh",
                "input_tokens": 2000,
                "cache_read_tokens": 92000,
                "output_tokens": 250,
            },
        ]
        metrics = ac.extract_metrics_from_transcript(
            records=tail,
            fallback_latest=None,
            hook_model_name="gemini-4-neon-xhigh",
            last_user_input="查一下状态",
            head_records=head,
        )
        conv_info = self.make_conv_info(title="Pipeline Refactoring And Verification")
        rec = ac.recommend_model_tier(metrics, is_btw=False, conv_info=conv_info)
        self.assertTrue(rec["is_orchestrator"])
        self.assertTrue(rec["is_research"])
        self.assertEqual(rec["rec_tier"], "heavy")
        self.assertEqual(rec["diff"], 0)

        snap = ac.build_pet_snapshot("team-1", metrics, conv_info, rec, triggers=[])
        self.assertEqual(snap["summaryTip"], "")

    def test_balanced_btw_no_light_downgrade_spam(self):
        metrics = self.make_metrics(
            model_id="gemini-4-carbon-high",
            ctx=80_000,
            recent_prompts=["项目进展如何"],
            avg_out=350.0,
            turn_steps=1,
        )
        conv_info = self.make_conv_info(is_btw=True)
        rec = ac.recommend_model_tier(metrics, is_btw=True, conv_info=conv_info)
        self.assertEqual(rec["rec_tier"], "light")
        self.assertEqual(rec["diff"], 1)

        snap = ac.build_pet_snapshot("btw-1", metrics, conv_info, rec, triggers=[])
        self.assertEqual(snap["summaryTip"], "")

        md, _, triggers = ac.evaluate_advice(metrics, conv_info, {"over_tier_streak": 3})
        self.assertIsNone(md)
        self.assertEqual(triggers, [])

    def test_system_subagent_transcript_head_blocked(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            tpath = tmp_path / "transcript.jsonl"
            lines = [
                {"step_index": 0, "source": "SYSTEM", "type": "SYSTEM_MESSAGE", "content": "worker init"},
                {
                    "step_index": 1,
                    "source": "MODEL",
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4-hydrogen-tiered-high",
                    "input_tokens": 5000,
                    "cache_read_tokens": 350000,
                    "output_tokens": 400,
                },
            ]
            tpath.write_text("\n".join(json.dumps(x) for x in lines), encoding="utf-8")

            env = os.environ.copy()
            env["PLUGIN_DATA"] = str(tmp_path / "pdata")
            env["ANTIGRAVITY_APP_DATA_DIR"] = str(tmp_path / "empty_app")
            env["ADVISOR_DISABLE_PET_PUSH"] = "1"
            payload = {
                "conversationId": "11111111-1111-1111-1111-111111111111",
                "transcriptPath": str(tpath),
                "modelName": "gemini-4-hydrogen-tiered-high",
            }
            proc = subprocess.run(
                [sys.executable, str(SCRIPT_DIR / "advise_context.py")],
                input=json.dumps(payload),
                text=True,
                capture_output=True,
                env=env,
                check=True,
            )
            self.assertEqual(json.loads(proc.stdout), {})


if __name__ == "__main__":
    unittest.main(verbosity=2)
