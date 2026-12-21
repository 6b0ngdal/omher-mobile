"""Wave 9 bridge tests: server quota watchdog, TermChat pending queue persistence, pure-stdlib telemetry & 0-bot peer forwarding."""
import asyncio
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

BRIDGE_DIR = Path(__file__).resolve().parent.parent
if str(BRIDGE_DIR) not in sys.path:
    sys.path.insert(0, str(BRIDGE_DIR))

import omher_bridge as ob


class _FakePeerLink:
    def __init__(self, peer: str, label: str, telemetry_reply: dict):
        self.peer = peer
        self.label = label
        self.host = f"{peer}.local"
        self.connected = True
        self.rows = []  # 0 bots!
        self.calls: list[tuple[str, dict]] = []
        self._reply = telemetry_reply

    async def call(self, op: str, params: dict, timeout: float | None = None):
        self.calls.append((op, params))
        return dict(self._reply)

    async def close(self):
        self.connected = False


class QuotaWatchdogAndWave9Tests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.omher_home = self.root / ".omher"
        self.hermes_home = self.root / ".hermes"
        self.hermes_home.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_expired_saturation_does_not_limit_the_account_or_extend_the_next_reset(self):
        for other, state in ((20, "ok"), (85, "near"), (100, "limited")):
            with self.subTest(other=other):
                p = ob._finish({"state": "limited", "windows": [
                    {"used_percent": 100, "resets_at": 1}, {"used_percent": other, "resets_at": 5000},
                ]}, 2)
                self.assertEqual(p["state"], state)
                self.assertNotIn("used_percent", p["windows"][0])
        usage = {"state": "limited", "windows": [
            {"used_percent": 100, "resets_at": 50}, {"used_percent": 70, "resets_at": 900},
            {"used_percent": 100, "resets_at": 8000, "model": "opus"},
        ]}
        self.assertEqual(ob._account_reset_at({"usage": usage}), 50)
        with mock.patch.object(ob, "_claude_email", return_value="user@example.com"):
            row = ob.claude_accounts(self.root, 1, usage)[0]
            self.assertEqual(row["resets_at"], 50)

    async def test_watch_never_replaces_a_new_selection_or_acts_after_opt_out(self):
        bridge = ob.Bridge(hermes_home=self.hermes_home, omher_home=self.omher_home, token="test-token", eager=False)
        self.addAsyncCleanup(bridge.close)
        for aid in ("manual", "backup"):
            path = Path(ob.add_account("codex", aid, self.root)["dir"])
            (path / "auth.json").write_text("{}", encoding="utf-8")
        own = self.root / ".codex"
        own.mkdir()
        (own / "auth.json").write_text("{}", encoding="utf-8")
        root = ob.omher_accounts_root(self.root)
        def snapshot(*args, **kwargs):
            rows = [{"id": "default", "state": "limited"}, {"id": "backup", "state": "ready"}]
            if change == "manual":
                ob.set_active_account("codex", "manual", self.root)
            elif change == "manual_aba":
                ob.set_active_account("codex", "manual", self.root)
                ob.set_active_account("codex", "default", self.root)
            elif change == "enabled_aba":
                ob.write_quota_watch({"enabled": False}, self.omher_home)
                ob.write_quota_watch({"enabled": True}, self.omher_home)
            elif change == "logout":
                (root / "codex" / "backup" / "auth.json").unlink()
            else:
                ob.write_quota_watch({change: False}, self.omher_home)
            return {"groups": [{"cli": "codex", "active": "default", "accounts": rows}]}

        for change in ("manual", "enabled", "auto_switch", "manual_aba", "enabled_aba", "logout"):
            with self.subTest(change=change):
                ob.write_quota_watch({"enabled": True, "auto_switch": True}, self.omher_home)
                ob.set_active_account("codex", "default", self.root)
                with mock.patch.object(ob, "read_accounts", side_effect=snapshot):
                    events = await bridge.poll_quota_watch_once(force=True, user_home=self.root)
                self.assertNotIn("switched", [e["kind"] for e in events])
                self.assertEqual(ob._read_active(root)["codex"], "manual" if change == "manual" else "default")

    async def test_automatic_selection_requires_the_same_snapshot_and_yields_to_server_control(self):
        bridge = ob.Bridge(hermes_home=self.hermes_home, omher_home=self.omher_home, token="test-token", eager=False)
        self.addAsyncCleanup(bridge.close)
        for aid in ("a", "b"):
            path = Path(ob.add_account("codex", aid, self.root)["dir"])
            (path / "auth.json").write_text("{}", encoding="utf-8")
        ob.set_active_account("codex", "a", self.root)

        async def group():
            return next(g for g in (await bridge.op_accounts_list({}))["groups"] if g["cli"] == "codex")

        with mock.patch.object(Path, "home", return_value=self.root):
            before = await group()
            self.assertFalse(before["server_auto"])
            params = {"cli": "codex", "account": "b", "expected_active": "a",
                      "expected_version": before["selection_version"], "automatic": True}
            ob.write_quota_watch({"enabled": True}, self.omher_home)
            ob.write_quota_watch({"enabled": False}, self.omher_home)
            with self.assertRaises(ob.BridgeError) as changed:
                await bridge.op_accounts_set_active(params)
            self.assertEqual(changed.exception.code, "changed")
            self.assertEqual((await group())["active"], "a")
            params["expected_version"] = (await group())["selection_version"]
            ob.set_active_account("codex", "b", self.root)
            ob.set_active_account("codex", "a", self.root)
            with self.assertRaises(ob.BridgeError) as changed:
                await bridge.op_accounts_set_active(params)
            self.assertEqual(changed.exception.code, "changed")
            self.assertEqual((await group())["active"], "a")
            ob.write_quota_watch({"enabled": True}, self.omher_home)
            current = await group()
            self.assertTrue(current["server_auto"])
            params["expected_version"] = current["selection_version"]
            with self.assertRaises(ob.BridgeError) as watch:
                await bridge.op_accounts_set_active(params)
            self.assertEqual(watch.exception.code, "changed")
            await bridge.op_accounts_set_active({**params, "automatic": False})
            self.assertEqual((await group())["active"], "b")

    def test_bad_active_record_is_never_replaced_or_followed(self):
        root = ob.omher_accounts_root(self.root)
        root.mkdir(parents=True)
        for value in (b"{", b'{"claude":1}', b'{"codex":"a","codex":"b"}'):
            (root / "active.json").write_bytes(value)
            with self.assertRaises(ob.BridgeError):
                ob.set_active_account("codex", "default", self.root)
            self.assertEqual((root / "active.json").read_bytes(), value)
        (root / "active.json").unlink()
        (root / "active.json").symlink_to(self.root / "other.json")
        with self.assertRaises(ob.BridgeError):
            ob.set_active_account("codex", "default", self.root)
        self.assertTrue((root / "active.json").is_symlink())

    def test_same_id_recreated_during_a_read_is_a_different_selection(self):
        root = ob.omher_accounts_root(self.root)
        for attempt in range(2):
            path = Path(ob.add_account("codex", "work", self.root)["dir"])
            (path / "auth.json").write_text("{}", encoding="utf-8")
            if attempt == 0:
                rows = ob.read_accounts(self.root, which=lambda _: None)["groups"]
                version = next(g["selection_version"] for g in rows if g["cli"] == "codex")
                ob.remove_account("codex", "work", self.root)
        with self.assertRaises(ob.BridgeError) as problem:
            ob.set_active_account("codex", "work", self.root, expected_active="default", expected_version=version)
        self.assertEqual(problem.exception.code, "changed")
        self.assertEqual(ob._read_active(root), {})

    async def test_obsolete_sign_in_cleanup_and_open_menus_do_not_modify_a_replacement(self):
        bridge = ob.Bridge(hermes_home=self.hermes_home, omher_home=self.omher_home, token="test-token", eager=False)
        self.addAsyncCleanup(bridge.close)
        with mock.patch.object(Path, "home", return_value=self.root):
            first = ob.add_account("codex", "work", self.root)
            ob.remove_account("codex", "work", self.root)
            nxt = ob.add_account("codex", "work", self.root)
            root = Path(nxt["dir"])
            expected = (root / "account.json").read_bytes()
            for op in (bridge.op_accounts_discard, bridge.op_accounts_label, bridge.op_accounts_remove):
                with self.subTest(op=op.__name__):
                    with self.assertRaises(ob.BridgeError) as changed:
                        await op({"cli": "codex", "account": "work", "label": "old",
                                  "expected_version": first["record_version"]})
                    self.assertEqual(changed.exception.code, "changed")
                    self.assertEqual((root / "account.json").read_bytes(), expected)
            await bridge.op_accounts_discard({"cli": "codex", "account": "work",
                                              "expected_version": nxt["record_version"]})
            self.assertFalse(root.exists())

    async def test_lost_login_is_not_evidence_of_a_quota_reset(self):
        bridge = ob.Bridge(hermes_home=self.hermes_home, omher_home=self.omher_home, token="test-token", eager=False)
        self.addAsyncCleanup(bridge.close)
        ob.write_quota_watch({"enabled": True, "auto_switch": False}, self.omher_home)
        for row in ({"state": "limited", "resets_at": 2}, {"state": "login"}, {"state": "ready"}):
            data = {"groups": [{"cli": "codex", "active": "default", "accounts": [{"id": "default", **row}]}]}
            with mock.patch.object(ob, "read_accounts", return_value=data):
                events = await bridge.poll_quota_watch_once(now=3, force=True, user_home=self.root)
            self.assertNotIn("reset_ready", [e["kind"] for e in events])

    def test_a_rejected_late_automatic_switch_does_not_write_the_selection(self):
        for aid in ("manual", "backup"):
            path = Path(ob.add_account("codex", aid, self.root)["dir"])
            (path / "auth.json").write_text("{}", encoding="utf-8")
        ob.set_active_account("codex", "manual", self.root)
        with self.assertRaises(ob.BridgeError) as problem:
            ob.set_active_account("codex", "backup", self.root, expected_active="default")
        self.assertEqual(problem.exception.code, "changed")
        self.assertEqual(ob._read_active(ob.omher_accounts_root(self.root))["codex"], "manual")
        ob.set_active_account("codex", "backup", self.root, expected_active="manual")
        self.assertEqual(ob._read_active(ob.omher_accounts_root(self.root))["codex"], "backup")

    def test_quota_watch_config_0600_and_symlink_refusal(self) -> None:
        default_cfg = ob.read_quota_watch(self.omher_home)
        self.assertEqual(default_cfg, {"enabled": False, "auto_switch": True, "switch_at": 90, "notify_reset": True})

        saved = ob.write_quota_watch({"enabled": True, "switch_at": 120, "notify_reset": False}, self.omher_home)
        self.assertEqual(saved["enabled"], True)
        self.assertEqual(saved["switch_at"], 100)  # clamped to 50..100
        self.assertEqual(saved["notify_reset"], False)

        path = self.omher_home / "quota-watch.json"
        self.assertTrue(path.exists())
        if os.name != "nt":
            mode = stat.S_IMODE(path.stat().st_mode)
            self.assertEqual(mode, 0o600)

        # Symlink target must be refused
        evil = self.root / "evil.json"
        evil.write_text("{}", encoding="utf-8")
        path.unlink()
        os.symlink(evil, path)
        with self.assertRaises(ob.BridgeError):
            ob.read_quota_watch(self.omher_home)
        with self.assertRaises(ob.BridgeError):
            ob.write_quota_watch({"enabled": False}, self.omher_home)

    async def test_quota_watchdog_auto_switch_limited_and_reset_ready_events(self) -> None:
        ob.write_quota_watch({"enabled": True, "auto_switch": True, "switch_at": 90, "notify_reset": True}, self.omher_home)
        bridge = ob.Bridge(hermes_home=self.hermes_home, omher_home=self.omher_home, token="test-token", eager=False)
        emitted: list[tuple[str, dict]] = []

        async def fake_emit(event: str, bot: str = "", **fields) -> None:
            emitted.append((event, fields))

        bridge.emit = fake_emit  # type: ignore[method-assign]
        switched_to: list[tuple[str, str]] = []

        def fake_set_active(cli, account_id, user_home=None, *, expected_active, expected_version):
            self.assertRegex(expected_version, r"^[a-f0-9]{64}$")
            self.assertEqual(expected_active, "default")
            switched_to.append((cli, account_id))

        sample_limited = {
            "groups": [
                {
                    "cli": "claude",
                    "installed": True,
                    "active": "default",
                    "accounts": [
                        {
                            "id": "default",
                            "label": "Personal",
                            "state": "limited",
                            "resets_at": 2000.0,
                            "usage": {"state": "limited", "windows": [{"label": "5 hours", "used_percent": 100, "resets_at": 2000.0}]},
                        },
                        {
                            "id": "work",
                            "label": "Work Pro",
                            "state": "ready",
                            "usage": {"state": "ok", "windows": [{"label": "5 hours", "used_percent": 18, "resets_at": 5000.0}]},
                        },
                    ],
                }
            ]
        }

        with mock.patch.object(ob, "read_accounts", return_value=sample_limited), mock.patch.object(ob, "set_active_account", side_effect=fake_set_active):
            evs = await bridge.poll_quota_watch_once(now=1500.0, force=True)

        self.assertEqual(switched_to, [("claude", "work")])
        kinds = [e["kind"] for e in evs]
        self.assertIn("limited", kinds)
        self.assertIn("switched", kinds)
        self.assertTrue(any(ev == "accounts.quota" and f.get("kind") == "switched" and f.get("to_account") == "work" for ev, f in emitted))
        self.assertTrue(any(ev == "accounts.update" for ev, _ in emitted))

        # Second tick after reset time has passed emits reset_ready
        emitted.clear()
        sample_reset = {
            "groups": [
                {
                    "cli": "claude",
                    "installed": True,
                    "active": "work",
                    "accounts": [
                        {"id": "default", "label": "Personal", "state": "ready", "usage": {"state": "ok", "windows": [{"label": "5 hours", "used_percent": 0, "resets_at": 9000.0}]}},
                        {"id": "work", "label": "Work Pro", "state": "active", "usage": {"state": "ok", "windows": [{"label": "5 hours", "used_percent": 20, "resets_at": 9000.0}]}},
                    ],
                }
            ]
        }
        with mock.patch.object(ob, "read_accounts", return_value=sample_reset):
            evs2 = await bridge.poll_quota_watch_once(now=2500.0, force=True)
        self.assertEqual([e["kind"] for e in evs2], ["reset_ready"])
        self.assertTrue(any(ev == "accounts.quota" and f.get("kind") == "reset_ready" for ev, f in emitted))

    def test_term_queue_persistence_0600_caps_and_cancel(self) -> None:
        added = ob.term_queue_add("sess-1", "run pytest", 1_900_000_000_000, self.omher_home)
        item_id = added["item"]["id"]
        self.assertEqual(len(added["items"]), 1)
        self.assertEqual(added["item"]["scheduled_at"], 1_900_000_000_000)

        qfile = self.omher_home / "term-queue.json"
        self.assertTrue(qfile.exists())
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(qfile.stat().st_mode), 0o600)

        listed = ob.term_queue_list("sess-1", self.omher_home)
        self.assertEqual([x["id"] for x in listed["items"]], [item_id])
        self.assertEqual(ob.term_queue_list("other", self.omher_home)["items"], [])

        # Text length cap (8000) enforced
        with self.assertRaises(ob.BridgeError):
            ob.term_queue_add("sess-1", "x" * 8001, None, self.omher_home)

        cancelled = ob.term_queue_cancel(item_id, self.omher_home)
        self.assertTrue(cancelled["removed"])
        self.assertEqual(ob.term_queue_list("sess-1", self.omher_home)["items"], [])

    async def test_telemetry_cannot_cross_a_replaced_or_closed_link(self) -> None:
        bridge = ob.Bridge(hermes_home=self.hermes_home, omher_home=self.omher_home, token="test-token", eager=False)
        for replaced in (True, False):
            link = _FakePeerLink("worker", "First", {})
            bridge.peers["worker"] = link

            async def late(*_):
                if replaced:
                    bridge.peers["worker"] = _FakePeerLink("worker", "Next", {})
                else:
                    await link.close()
                return {"host": "First", "cpu_percent": 20}

            link.call = late
            with self.assertRaises(ob.BridgeError) as err:
                await bridge.op_system_telemetry({"peer": "worker"})
            self.assertEqual(err.exception.code, "peer_offline")

    async def test_system_telemetry_pure_stdlib_and_zero_bot_peer_forwarding(self) -> None:
        # Local pure-stdlib read using synthetic /proc fixture
        proc = self.root / "proc"
        proc.mkdir()
        (proc / "stat").write_text("cpu  100 0 50 850 0 0 0 0 0 0\n", encoding="utf-8")
        (proc / "meminfo").write_text("MemTotal:       16777216 kB\nMemAvailable:    8388608 kB\n", encoding="utf-8")
        (proc / "loadavg").write_text("0.42 0.35 0.28 1/200 1234\n", encoding="utf-8")
        (proc / "uptime").write_text("86400.50 10000.00\n", encoding="utf-8")

        tel = ob.read_system_telemetry(self.root, proc_root=proc)
        self.assertEqual(tel["mem_total_bytes"], 16777216 * 1024)
        self.assertEqual(tel["mem_used_bytes"], 8388608 * 1024)
        self.assertEqual(tel["mem_percent"], 50.0)
        self.assertEqual((tel["load_1m"], tel["load_5m"], tel["load_15m"]), (0.42, 0.35, 0.28))
        self.assertEqual(tel["uptime_s"], 86400)
        self.assertGreater(tel["disk_total_bytes"], 0)

        # 0-bot connected peer forwarding via op_system_telemetry
        bridge = ob.Bridge(hermes_home=self.hermes_home, omher_home=self.omher_home, token="test-token", eager=False)
        fake_peer = _FakePeerLink(
            "gpu-box",
            "GPU Box",
            {"host": "gpu-box", "cpu_percent": 44.5, "mem_used_bytes": 1000, "mem_total_bytes": 4000, "mem_percent": 25.0,
             "load_1m": 2.0, "load_5m": 1.5, "load_15m": 1.0, "uptime_s": 5000, "disk_used_bytes": 10, "disk_total_bytes": 100,
             "disk_free_bytes": 90, "disk_percent": 10.0, "ts": 123456},
        )
        bridge.peers["gpu-box"] = fake_peer  # type: ignore[assignment]
        res = await bridge.op_system_telemetry({"peer": "gpu-box"})
        self.assertEqual(res["peer"], "gpu-box")
        self.assertEqual(res["label"], "GPU Box")
        self.assertEqual(res["cpu_percent"], 44.5)
        self.assertEqual(fake_peer.calls, [("system.telemetry", {})])


if __name__ == "__main__":
    unittest.main()
