"""Ghost Hub advisor delivery tests with independent destination outcomes."""

import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import advise_context as advisor


class TestGhostHubAdvisor(unittest.TestCase):
    def test_delivery_counters_retry_only_the_failed_destination(self):
        for failing in ("last_pushed_step", "last_pushed_hub_step"):
            with self.subTest(failing=failing), tempfile.TemporaryDirectory(dir=ROOT) as tmp:
                desktop_key, hub_key = "last_pushed_step", "last_pushed_hub_step"
                delivered = hub_key if failing == desktop_key else desktop_key
                event = json.dumps({"conversationId": "aaaaaaaa"})
                state = Path(tmp) / "state" / "aaaaaaaa.json"
                outcomes = {key: ([False, True] if key == failing else [True]) for key in (desktop_key, hub_key)}
                with (
                    patch.dict(os.environ, {"PLUGIN_DATA": tmp}, clear=True),
                    patch.object(advisor, "inspect_conversation_db", return_value={
                        "is_btw": False, "is_subagent": False, "fallback_latest": {},
                    }),
                    patch.object(advisor, "extract_metrics_from_transcript", return_value={
                        "ctx": 180_000, "step_index": 7, "is_final_reply": True,
                    }),
                    patch.object(advisor, "recommend_model_tier"),
                    patch.object(advisor, "evaluate_advice", return_value=(None, {}, ["ctx_tier"])),
                    patch.object(advisor, "build_pet_snapshot", return_value={"conversationId": "aaaaaaaa"}) as snapshot,
                    patch.object(advisor, "push_to_deskpet", side_effect=outcomes[desktop_key]) as desktop,
                    patch.object(advisor, "push_to_ghost_hub", side_effect=outcomes[hub_key]) as hub,
                    patch("sys.stdout", new_callable=io.StringIO),
                ):
                    def run_hook():
                        with patch("sys.stdin", io.StringIO(event)):
                            advisor.run_hook()
                        return json.loads(state.read_text())

                    first = run_hook()
                    self.assertEqual(first[delivered], 7)
                    self.assertNotIn(failing, first)
                    second = run_hook()
                    self.assertEqual((second[desktop_key], second[hub_key]), (7, 7))
                    run_hook()
                    self.assertEqual(desktop.call_count, len(outcomes[desktop_key]))
                    self.assertEqual(hub.call_count, len(outcomes[hub_key]))
                    self.assertEqual(snapshot.call_args.kwargs["triggers"], ["ctx_tier"])

    def test_hub_post_uses_only_control_token_in_live_mode(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            directory = Path(tmp)
            config = directory / "composer-ghosts.json"
            token = "a" * 48
            (directory / "hub-control-token").write_text(token)
            (directory / "hub-ui-token").write_text("b" * 48)
            with (
                patch.dict(os.environ, {"DESKPET_SUPPORT_DIR": tmp}, clear=True),
                patch.object(advisor.http.client, "HTTPConnection") as connect,
            ):
                connection = connect.return_value
                health = MagicMock()
                health.__enter__.return_value.status = 200
                response = MagicMock()
                response.__enter__.return_value.status = 204
                payload = {"conversationId": "aaaaaaaa", "ctxTokens": 180_000}
                for settings in [
                    {"enabled": True},
                    {"enabled": False, "mode": "live"},
                    {"enabled": 1, "mode": "live"},
                    {"enabled": True, "mode": "live", "port": 47921},
                ]:
                    config.write_text(json.dumps(settings))
                    self.assertFalse(advisor.push_to_ghost_hub(payload))
                connect.assert_not_called()

                config.write_text(json.dumps({"enabled": True, "mode": "live", "port": 47932}))
                health.__enter__.return_value.read.return_value = b'{"ok": true, "service": "unrelated"}'
                connection.getresponse.return_value = health
                self.assertFalse(advisor.push_to_ghost_hub(payload))
                connection.request.assert_called_once_with("GET", "/health")
                connect.reset_mock()

                health.__enter__.return_value.read.return_value = b'{"ok": true, "service": "antipet-ghost-hub"}'
                connection.getresponse.side_effect = [health, response]
                self.assertTrue(advisor.push_to_ghost_hub(payload))
                connect.assert_called_once_with("127.0.0.1", 47932, timeout=0.045)
                probe, post = connection.request.call_args_list
                self.assertEqual(probe.args, ("GET", "/health"))
                method, route, body, headers = post.args
                self.assertEqual((method, route), ("POST", "/advisor"))
                self.assertEqual(json.loads(body), payload)
                self.assertEqual(headers["X-Antipet-Token"], token)
                connection.close.assert_called_once()
