"""Bridge hardening: a slow UI socket stalls only itself, a Stop sent after a message reaches Hermes after it, each bot's
Hermes home is its own without moving the process environment, a gateway that is back is not answered offline,
`bots.ready` says rate-limited instead of ready, attachments survive a refused send, the quota watchdog ranks unknown
use last, never bounces and runs once per computer, the agent catalogs read each model's own levels, and a git read that
runs past its time is stopped with everything it started (BOUNDARY rules 39, 62 and 101)."""
from __future__ import annotations

import asyncio
import base64
import contextlib
import contextvars
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from contextlib import AsyncExitStack
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import omher_bridge as ob  # noqa: E402
from test_bridge import TOKEN, BridgeCase, Env, FakeClient, GatewayRPCError  # noqa: E402

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None

LOG = "omher.bridge"


class StuckSocket:
    """A UI socket whose reader stopped: every send waits until ``release`` is set."""

    def __init__(self):
        self.release = asyncio.Event()
        self.sending = asyncio.Event()
        self.sent: list[str] = []
        self.closed: tuple | None = None

    async def send(self, text):
        self.sending.set()
        await self.release.wait()
        self.sent.append(text)

    async def close(self, code=1000, reason=""):
        self.closed = (code, reason)


class RecordingSocket:
    def __init__(self):
        self.sent: list[str] = []
        self.got = asyncio.Event()

    async def send(self, text):
        self.sent.append(text)
        self.got.set()

    async def close(self, code=1000, reason=""):
        pass


def fake_hermes_constants():
    """A stand-in for `hermes_constants` with Hermes' context-local home override."""
    home = contextvars.ContextVar("hermes_home_override", default=None)
    mod = types.ModuleType("hermes_constants")
    mod.set_hermes_home_override = lambda path: home.set(str(path))
    mod.reset_hermes_home_override = lambda token: home.reset(token)
    mod.get_hermes_home = lambda: home.get() or os.environ.get("HERMES_HOME")
    return mod


async def wait_for(pred, timeout=5.0):
    end = asyncio.get_running_loop().time() + timeout
    while not pred():
        if asyncio.get_running_loop().time() > end:
            raise AssertionError("timed out")
        await asyncio.sleep(0.005)


class UiSockets(BridgeCase):
    async def test_emit_slow_client_does_not_block_others(self):
        async with Env() as env:
            s = await self.open(env)
            self.assertTrue((await s.req("hello"))["ok"])
            stuck = StuckSocket()
            env.bridge._attach_client(stuck)
            await asyncio.wait_for(env.bridge.emit("elsewhere.update", "kami"), 1)
            await s.until(lambda ev: any(e["event"] == "elsewhere.update" for e in ev), timeout=2)
            await asyncio.wait_for(stuck.sending.wait(), 2)  # its own writer waits in its own send
            self.assertEqual(stuck.sent, [])
            env.bridge._detach_client(stuck)

    async def test_emit_overflow_closes_only_that_client(self):
        async with Env() as env:
            s = await self.open(env)
            self.assertTrue((await s.req("hello"))["ok"])
            stuck = StuckSocket()
            env.bridge._attach_client(stuck)
            with self.assertLogs(LOG, "WARNING"):
                for _ in range(ob.UI_OUTBOX_MAX + 2):
                    await env.bridge.emit("elsewhere.update", "kami")
            await wait_for(lambda: stuck.closed is not None)
            self.assertEqual(stuck.closed[0], 1013)
            self.assertNotIn(stuck, env.bridge.clients)
            self.assertTrue((await s.req("hello"))["ok"])  # the page that reads is still served

    async def test_emit_unserializable_logs_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = ob.Bridge(token=TOKEN, hermes_home=Path(tmp))
            a, b = RecordingSocket(), RecordingSocket()
            bridge._attach_client(a)
            bridge._attach_client(b)
            with self.assertLogs(LOG, "ERROR") as cm:
                await bridge.emit("elsewhere.update", "kami", bad=object())
            self.assertEqual(len(cm.output), 1)  # once for the event, not once per socket
            await bridge.emit("elsewhere.update", "kami")
            await asyncio.wait_for(a.got.wait(), 2)
            await asyncio.wait_for(b.got.wait(), 2)
            self.assertEqual([json.loads(x)["event"] for x in a.sent], ["elsewhere.update"])
            self.assertEqual([json.loads(x)["event"] for x in b.sent], ["elsewhere.update"])
            await bridge.close()

    async def test_pump_keeps_draining_with_blocked_client(self):
        async with Env() as env:
            s = await self.open(env)
            self.assertTrue((await s.req("chat.open", bot="kami"))["ok"])
            env.bridge._attach_client(StuckSocket())
            gate = asyncio.Event()
            reads = []

            async def slow_routines():
                reads.append(1)
                await gate.wait()
            env.bridge.poll_routines_once = slow_routines
            c = env.clients["kami"]
            c.push("cron.changed")
            await wait_for(lambda: reads == [1])  # a re-read under way, held
            for _ in range(3):
                c.push("cron.changed")
            c.push("sessions.changed")
            await s.until(lambda ev: any(e["event"] == "elsewhere.update" for e in ev), timeout=2)
            self.assertEqual(c.events.qsize(), 0)
            self.assertEqual(reads, [1])  # the ones during it wait for it, coalesced
            gate.set()
            await asyncio.wait_for(env.bridge._routines_task, 2)
            self.assertEqual(reads, [1, 1])  # plus exactly one after it

    async def test_interrupt_after_send_is_ordered(self):
        async with Env() as env:
            s = await self.open(env)
            self.assertTrue((await s.req("chat.open", bot="kami"))["ok"])
            c = env.clients["kami"]
            order: list[str] = []
            orig_rpc = c.rpc

            async def rpc(method, **params):
                if method in ("prompt.submit", "session.interrupt"):
                    order.append(method)
                return await orig_rpc(method, **params)
            c.rpc = rpc
            queued: list[tuple] = []
            orig_run = env.bridge._run_frame

            async def run(ws, frame, prev=None, *, phone):
                queued.append((frame.get("op") if isinstance(frame, dict) else None, prev is not None))
                return await orig_run(ws, frame, prev, phone=phone)
            env.bridge._run_frame = run
            release = threading.Event()

            def held_links(text, home):  # chat.send's first step off the loop waits until the Stop has arrived
                release.wait(5)
                return ""
            with mock.patch.object(ob, "term_link_blocks", held_links):
                send = asyncio.ensure_future(s.req("chat.send", bot="kami", text="hi"))
                stop = asyncio.ensure_future(s.req("chat.interrupt", bot="kami"))
                await wait_for(lambda: ("chat.interrupt", True) in queued or "session.interrupt" in order)
                release.set()
                self.assertTrue((await send)["ok"])
                self.assertTrue((await stop)["ok"])
            self.assertEqual(order, ["prompt.submit", "session.interrupt"])

    async def test_reads_still_run_beside_an_ordered_send(self):
        async with Env() as env:
            s = await self.open(env)
            self.assertTrue((await s.req("chat.open", bot="kami"))["ok"])
            release = threading.Event()

            def held_links(text, home):
                release.wait(5)
                return ""
            with mock.patch.object(ob, "term_link_blocks", held_links):
                send = asyncio.ensure_future(s.req("chat.send", bot="kami", text="hi"))
                self.assertTrue((await s.req("bots.list"))["ok"])  # answered while the send waits
                release.set()
                self.assertTrue((await send)["ok"])


class BotHomes(unittest.IsolatedAsyncioTestCase):
    async def test_env_snapshot_never_sees_other_bot_home(self):
        consts = fake_hermes_constants()
        inside, release = threading.Event(), threading.Event()

        def work():
            seen = consts.get_hermes_home()
            inside.set()
            release.wait(5)
            return seen
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, {"hermes_constants": consts}), \
                mock.patch.dict(os.environ, {"HERMES_HOME": "/hermes/root"}):
            bridge = ob.Bridge(token=TOKEN, hermes_home=Path(tmp))
            task = asyncio.ensure_future(bridge._with_bot_home("/hermes/root/profiles/a", work))
            self.assertTrue(await asyncio.to_thread(inside.wait, 5))
            snapshot = await asyncio.to_thread(lambda: {**os.environ})  # another worker thread, mid-call
            release.set()
            seen = await task
        self.assertEqual(seen, "/hermes/root/profiles/a")
        self.assertEqual(snapshot["HERMES_HOME"], "/hermes/root")

    async def test_eager_attach_is_concurrent(self):
        consts = fake_hermes_constants()
        both_in = asyncio.Barrier(2)
        entered: list[str] = []

        @contextlib.asynccontextmanager
        async def connect_gateway(endpoint=None):
            entered.append(consts.get_hermes_home())
            await asyncio.wait_for(both_in.wait(), 2)  # each attach waits for the other: serial attaches never meet
            yield FakeClient("x")
        gateway_client = types.ModuleType("hermes_cli.gateway_client")
        gateway_client.connect_gateway = connect_gateway
        hermes_cli = types.ModuleType("hermes_cli")
        hermes_cli.gateway_client = gateway_client
        modules = {"hermes_cli": hermes_cli, "hermes_cli.gateway_client": gateway_client, "hermes_constants": consts}
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, modules), \
                mock.patch.dict(os.environ, {"HERMES_HOME": "/hermes/root"}):
            bridge = ob.Bridge(token=TOKEN, hermes_home=Path(tmp))
            async with AsyncExitStack() as stack:
                a, b = await asyncio.gather(bridge._default_connect(stack, Path("/h/profiles/a")),
                                            bridge._default_connect(stack, Path("/h/profiles/b")))
            self.assertEqual(os.environ["HERMES_HOME"], "/hermes/root")
        self.assertIsInstance(a, FakeClient)
        self.assertIsInstance(b, FakeClient)
        self.assertEqual(sorted(entered), ["/h/profiles/a", "/h/profiles/b"])


class Readiness(BridgeCase):
    NOT_READY = {"ok": False, "provider": "", "model": "", "error": "no usable credentials for anthropic"}

    async def test_chat_send_after_gateway_returns_is_not_offline(self):
        async with Env(fail=("kami",)) as env:
            s = await self.open(env)
            r = await s.req("chat.open", bot="kami")
            self.assertEqual(r["error"]["code"], "bot_offline")
            env.fail.clear()
            env.ready.add("kami")  # its gateway is back and Hermes' discovery reads it ready
            r = await s.req("chat.send", bot="kami", text="hi")
            self.assertTrue(r["ok"], r)
            self.assertEqual(env.endpoints[-1], "endpoint-kami")  # the ready owner, dialled as-is (rule 39)

    async def test_ready_profile_check_import_error_logged(self):
        async with Env(ready=[self.NOT_READY]) as env:
            s = await self.open(env)
            self.assertTrue((await s.req("chat.open", bot="kami"))["ok"])
            env.clients["kami"].model_info = {"model": "other-model", "provider": "anthropic", "reasoning_effort": "high"}
            with mock.patch.object(ob, "_check_profile_model_readiness", side_effect=ImportError("no hermes_cli")), \
                    self.assertLogs(LOG, "DEBUG") as cm:
                r = (await s.req("bots.ready", bot="kami"))["result"]
            self.assertFalse(r["ok"])
            self.assertTrue(any("ImportError" in line for line in cm.output), cm.output)

    async def test_ready_rate_limited_keeps_flag(self):
        limited = {"ok": False, "provider": "anthropic", "model": "claude-opus-5-5", "cooldown_until": 1794200000,
                   "error": "Anthropic credentials are rate-limited for claude-opus-5-5 until 10:00."}
        async with Env(ready=[limited], bot_chat=False) as env:
            s = await self.open(env)
            r = (await s.req("bots.ready", bot="kami"))["result"]
        self.assertEqual(r, {"ok": False, "provider": "anthropic", "model": "claude-opus-5-5", "error": limited["error"],
                             "limited": True, "cooldown_until": 1794200000.0})

    async def test_ready_failure_to_ask_is_not_ready_and_unknown_only_for_old_gateways(self):
        with mock.patch.object(ob, "READY_RETRY", (0.0, 0.0, None)):
            async with Env(ready=[GatewayRPCError("still_checking")]) as env:
                s = await self.open(env)
                r = (await s.req("bots.ready", bot="kami"))["result"]
            self.assertFalse(r["ok"])
            self.assertNotIn("unknown", r)
            self.assertIn("still_checking", r["error"])
            async with Env(ready=[RuntimeError("probe crashed")]) as env:
                s = await self.open(env)
                r = (await s.req("bots.ready", bot="kami"))["result"]
            self.assertFalse(r["ok"])
            self.assertNotIn("unknown", r)
            async with Env(lacks=("setup.runtime_check",)) as env:
                s = await self.open(env)
                r = (await s.req("bots.ready", bot="kami"))["result"]
            self.assertEqual((r["ok"], r.get("unknown")), (True, True))


class Peers(unittest.IsolatedAsyncioTestCase):
    async def test_peer_read_failure_is_logged(self):
        class Broken:
            def __aiter__(self):
                return self

            async def __anext__(self):
                raise RuntimeError("socket torn")
        link = ob.PeerLink("p1", "Mini", "mini.local", "ws://127.0.0.1:1/")
        link.ws, link.connected = Broken(), True
        waiting = asyncio.get_running_loop().create_future()
        link.pending["p1"] = waiting
        with self.assertLogs(LOG, "WARNING") as cm:
            await link._read()
        self.assertTrue(any("RuntimeError" in line for line in cm.output), cm.output)
        with self.assertRaises(ob.BridgeError) as err:
            await waiting
        self.assertEqual(err.exception.code, "bot_offline")
        self.assertIn("RuntimeError", err.exception.message)

    async def test_peer_closing_its_link_is_not_a_warning(self):
        class ConnectionClosed(Exception):  # websockets' name: a peer that closed is not a failure
            pass

        class Closed:
            def __aiter__(self):
                return self

            async def __anext__(self):
                raise ConnectionClosed()
        link = ob.PeerLink("p1", "Mini", "mini.local", "ws://127.0.0.1:1/")
        link.ws, link.connected = Closed(), True
        with self.assertNoLogs(LOG, "WARNING"):
            await link._read()
        self.assertFalse(link.connected)


class Attachments(BridgeCase):
    async def test_attachments_survive_failed_submit(self):
        png_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16).decode()
        async with Env() as env:
            s = await self.open(env)
            self.assertTrue((await s.req("chat.open", bot="kami"))["ok"])
            c = env.clients["kami"]
            orig_rpc = c.rpc
            refusals = [GatewayRPCError("busy")]

            async def rpc(method, **params):
                if method == "image.attach_bytes":
                    return {"attached": True, "path": "/h/cache/images/upload_1.png", "mime": "image/png",
                            "text": "[User attached image: upload_1.png]"}
                if method == "prompt.submit" and refusals:
                    c.calls.append((method, params))
                    raise refusals.pop()
                return await orig_rpc(method, **params)
            c.rpc = rpc
            aid = (await s.req("chat.attach", bot="kami", kind="image", name="shot.png",
                               data_base64=png_b64))["result"]["attachment_id"]
            first = await s.req("chat.send", bot="kami", text="look", attachment_ids=[aid])
            self.assertFalse(first["ok"])
            again = await s.req("chat.send", bot="kami", text="look", attachment_ids=[aid])
            self.assertTrue(again["ok"], again)
            self.assertEqual(c.find("prompt.submit")[-1]["attachments"],
                             [{"path": "/h/cache/images/upload_1.png", "mime": "image/png"}])
            spent = await s.req("chat.send", bot="kami", text="look", attachment_ids=[aid])
            self.assertEqual(spent["error"]["message"], "unknown or expired attachment_id")  # used once it went

    async def test_split_asked_uses_fresh_in_turn(self):
        async with Env() as env:
            s = await self.open(env)
            self.assertTrue((await s.req("chat.open", bot="kami"))["ok"])
            conn = env.bridge.conns["kami"]
            conn.in_turn = True
            orig_probe = env.bridge._probe_clarify_batch

            async def turn_ends_meanwhile(c):
                c.in_turn = False  # the running turn ended while the send was on its way
                return await orig_probe(c)
            env.bridge._probe_clarify_batch = turn_ends_meanwhile
            r = await s.req("chat.send", bot="kami", text="split this")
            self.assertTrue(r["ok"], r)
            self.assertEqual(conn.split_asked["text"], "split this")
            self.assertEqual(conn.split_waiting, {})


def accounts(active, *rows):
    return {"groups": [{"cli": "claude", "installed": True, "active": active, "accounts": list(rows)}]}


def acct(aid, state, pct=None, resets_at=None):
    row = {"id": aid, "label": aid, "state": state}
    if resets_at is not None:
        row["resets_at"] = resets_at
    if pct is not None:
        row["usage"] = {"state": "ok", "windows": [{"label": "5 hours", "used_percent": pct, "resets_at": resets_at or 9e9}]}
    return row


class QuotaWatch(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.omher_home = self.root / ".omher"
        ob.write_quota_watch({"enabled": True, "auto_switch": True, "switch_at": 90, "notify_reset": True}, self.omher_home)
        self.switched: list[tuple[str, str]] = []

    def tearDown(self):
        self._tmp.cleanup()

    def bridge(self, **kw) -> ob.Bridge:
        b = ob.Bridge(token=TOKEN, hermes_home=self.root / ".hermes", omher_home=self.omher_home, **kw)

        async def no_emit(event, bot="", **fields):
            pass
        b.emit = no_emit
        self.addAsyncCleanup(b.close)
        return b

    async def tick(self, bridge, data, now, **kw):
        def record(cli, aid, user_home=None, *, expected_active, expected_version):
            self.assertRegex(expected_version, r"^[a-f0-9]{64}$")
            self.assertEqual(expected_active, data["groups"][0]["active"])
            self.switched.append((cli, aid))

        with mock.patch.object(ob, "read_accounts", return_value=data), \
                mock.patch.object(ob, "set_active_account", side_effect=record):
            return await bridge.poll_quota_watch_once(now=now, force=kw.get("force", True))

    async def test_quota_switch_prefers_known_low_and_no_bounce(self):
        b = self.bridge()
        await self.tick(b, accounts("default", acct("default", "limited", 100, 2000.0), acct("unmeasured", "ready"),
                                    acct("low", "ready", 40)), 1500.0)
        self.assertEqual(self.switched, [("claude", "low")])  # unknown use is not 0 %
        await self.tick(b, accounts("low", acct("default", "ready", 10), acct("unmeasured", "ready"),
                                    acct("low", "active", 95)), 1600.0)
        self.assertEqual(self.switched[-1], ("claude", "unmeasured"))  # not straight back before default lifts
        await self.tick(b, accounts("unmeasured", acct("default", "ready", 10), acct("low", "limited", 100),
                                    acct("unmeasured", "active", 95)), 2100.0)
        self.assertEqual(self.switched[-1], ("claude", "default"))  # after it lifts it may be chosen again

    async def test_quota_watch_two_bridges_one_switch(self):
        data = accounts("default", acct("default", "limited", 100, 2000.0), acct("work", "ready", 18))
        first, second = self.bridge(), self.bridge()
        evs1 = await self.tick(first, data, 1500.0)
        evs2 = await self.tick(second, data, 1500.0)
        self.assertEqual(self.switched, [("claude", "work")])
        self.assertEqual(sorted(e["kind"] for e in evs1), ["limited", "switched"])
        self.assertEqual(evs2, [])  # not the owner: it neither notifies nor switches
        await first.close()
        # the next owner (a restart) knows what was said: no second `limited` for the same account
        after = accounts("work", acct("default", "limited", 100, 2000.0), acct("work", "active", 20))
        self.assertEqual(await self.tick(self.bridge(), after, 1600.0), [])

    @unittest.skipIf(fcntl is None, "POSIX file lock")
    async def test_active_account_write_waits_for_another_omhers_lock(self):
        user_home = self.root / "user"
        root = ob.omher_accounts_root(user_home)
        root.mkdir(parents=True)
        holder = subprocess.Popen(
            [sys.executable, "-c", "import fcntl, os, sys\nfd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT)\n"
             "fcntl.flock(fd, fcntl.LOCK_EX)\nprint('held', flush=True)\nsys.stdin.read()\n", str(root / ".active.lock")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual(holder.stdout.readline().strip(), "held")
            with mock.patch.object(ob, "ACTIVE_LOCK_WAIT", 0.2), self.assertRaises(TimeoutError):
                ob.set_active_account("claude", "default", user_home)
            self.assertFalse((root / "active.json").exists())
        finally:
            holder.stdin.close()
            holder.wait(5)
            holder.stdout.close()
        ob.set_active_account("claude", "default", user_home)  # free again: the write goes through
        self.assertEqual(json.loads((root / "active.json").read_text())["claude"], "default")

    async def test_quota_watch_retries_after_failed_read(self):
        b = self.bridge(clock=lambda: 100.0)
        data = accounts("default", acct("default", "limited", 100, 2000.0), acct("work", "ready", 18))
        with mock.patch.object(ob, "read_accounts", side_effect=OSError("disk")), self.assertRaises(OSError):
            await b.poll_quota_watch_once(now=1500.0)
        evs = await self.tick(b, data, 1500.0, force=False)  # same clock: a failed read did not count as a check
        self.assertIn("limited", [e["kind"] for e in evs])


class AgentCatalogs(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def write(self, rel, text):
        p = self.home / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")

    def test_codex_catalog_uses_configured_model_efforts(self):
        self.write(".codex/models_cache.json", json.dumps({"models": [
            {"slug": "gpt-a", "supported_reasoning_levels": [{"effort": "low"}, {"effort": "high"}],
             "default_reasoning_level": "high"},
            {"slug": "gpt-b", "supported_reasoning_levels": [{"effort": "minimal"}, {"effort": "medium"}]}]}))
        out = ob._read_agent_model_profile("codex", self.home)
        self.assertEqual((out["current_model"], out["current_effort"], out["efforts"]), ("gpt-a", "high", ["low", "high"]))
        self.write(".codex/config.toml", 'model = "gpt-b"\nmodel_reasoning_effort = "minimal"\n')
        out = ob._read_agent_model_profile("codex", self.home)
        self.assertEqual((out["current_model"], out["current_effort"], out["efforts"]),
                         ("gpt-b", "minimal", ["minimal", "medium"]))

    def test_omh_catalog_efforts_follow_route(self):
        self.write(".hermes/config.yaml", "model:\n  default: claude-x\n  provider: anthropic\n")
        with mock.patch.object(ob, "route_reasoning_levels", return_value=["low", "high"]) as route:
            out = ob._read_agent_model_profile("omh", self.home)
        self.assertEqual(out["efforts"], ["low", "high"])
        self.assertEqual(route.call_args.args[:2], ("anthropic", "claude-x"))

    def test_agy_current_model_is_listed_id(self):
        out = ob._read_agent_model_profile("agy", self.home)
        self.assertEqual(out["current_model"], "gemini-pro-orchestrator-neon")
        self.assertIn(out["current_model"], [m["id"] for m in out["models"]])

    def test_claude_alias_picks_the_newest_listed_model(self):
        self.write(".claude/settings.json", json.dumps({"model": "opus", "modelSettings": {
            "claude-opus-4-1": {}, "claude-opus-5-5": {}, "claude-opus-5": {}}}))
        self.assertEqual(ob._read_agent_model_profile("claude", self.home)["current_model"], "claude-opus-5-5")


@unittest.skipIf(os.name == "nt", "POSIX process groups")
class ProcessGroups(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.pidfile = self.dir / "grandchild.pid"
        self.script = self.dir / "forks.sh"
        # a CLI that starts a long-lived helper sharing its output, then waits on it
        self.script.write_text(f'#!/bin/sh\nsleep 30 &\necho $! > "{self.pidfile}"\nwait\n', encoding="utf-8")
        self.script.chmod(0o755)

    def tearDown(self):
        if self.pidfile.exists():
            with contextlib.suppress(ProcessLookupError, ValueError):
                os.kill(int(self.pidfile.read_text().strip()), 9)  # only the helper this test started
        self._tmp.cleanup()

    def assert_helper_gone(self):
        pid = int(self.pidfile.read_text().strip())
        end = time.monotonic() + 3
        while time.monotonic() < end:
            try:
                state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
            except FileNotFoundError:
                return
            if state == "Z":
                return
            time.sleep(0.02)
        self.fail(f"the helper {pid} outlived its CLI")

    def test_git_capped_timeout_kills_process_group(self):
        t = time.monotonic()
        self.assertIsNone(ob._git_capped([str(self.script)], self.dir, dict(os.environ), 0.5, 1000, {}))
        self.assertLess(time.monotonic() - t, 5)
        self.assert_helper_gone()

    def test_usage_cli_timeout_kills_process_group(self):
        # the CLI's helper shares its output, so a timeout that stopped only the CLI would leave the helper running
        with mock.patch.object(ob, "_CLI_USAGE_TIMEOUT", 0.5), mock.patch.dict(ob._CLI_USAGE_CACHE, clear=True):
            t = time.monotonic()
            self.assertIsNone(ob._run_usage_cli("agy", str(self.script), time.time()))
            self.assertLess(time.monotonic() - t, 5)
        self.assert_helper_gone()


if __name__ == "__main__":
    unittest.main()
