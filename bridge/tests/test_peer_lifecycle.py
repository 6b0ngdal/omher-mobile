"""One peer id has one current link. Replacement and detach settle calls and turns (BOUNDARY rule 31)."""
from __future__ import annotations

import asyncio
import secrets
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_bridge import BridgeCase, Env, ob  # noqa: E402
from test_threads import ok  # noqa: E402


class PeerLifecycle(BridgeCase):
    async def remote(self, host):
        env = Env(("mini",))
        env.bridge.token = secrets.token_hex(16)
        await self.enterAsyncContext(env)
        return env, dict(peer="box", label="Test box", host=host, url=env.url(env.bridge.token))

    async def asyncSetUp(self):
        local = await self.enterAsyncContext(Env())
        self.bridge = local.bridge
        self.first, self.second = await self.open(local), await self.open(local)
        self.remote_a, self.params = await self.remote("a.example")
        ok(await self.first.req("peers.attach", **self.params))
        ok(await self.first.req("chat.open", bot="box:mini"))
        self.link = self.bridge.peers["box"]

    def hold_hello(self, remote):
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold(_):
            entered.set()
            await release.wait()
            return {}

        remote.bridge.ops["hello"] = hold
        return entered, release

    async def test_detach_settles_an_inflight_read_with_the_loss_reason(self):
        entered, release = self.hold_hello(self.remote_a)
        pending = asyncio.create_task(self.link.call("hello", {}, timeout=3))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            ok(await self.second.req("peers.detach", peer="box"))
            with self.assertRaises(ob.BridgeError) as error:
                await pending
            self.assertEqual(error.exception.code, "bot_offline")
        finally:
            release.set()

    async def test_old_peer_address_cannot_read_or_send_to_the_replacement(self):
        target = {"bot": "box:mini", "expected_peer_host": self.params["host"]}
        original = ok(await self.first.req("chat.open", **target))
        remote, params = await self.remote("b.example")
        ok(await self.second.req("peers.attach", **params))
        current = ok(await self.second.req("chat.open", bot="box:mini"))
        self.assertEqual(original["session_id"], current["session_id"])
        client = remote.clients["mini"]
        before = len(client.find("session.resume"))
        for op, args in (("chat.open", {}), ("chat.send", {"text": "old", "expected_session_id": original["session_id"]})):
            with self.subTest(op=op):
                reply = await self.first.req(op, **target, **args)
                self.assertFalse(reply["ok"])
                self.assertEqual(reply["error"]["code"], "changed")
                for host in (self.params["host"], params["host"]):
                    self.assertNotIn(host, reply["error"]["message"])
        self.assertEqual((len(client.find("session.resume")) - before, len(client.find("prompt.submit"))), (0, 0))

    async def test_matching_peer_address_is_checked_here_and_not_forwarded(self):
        received = []

        async def capture(frame):
            received.append(frame)
            return {}

        self.remote_a.bridge.ops["chat.send"] = capture
        ok(await self.first.req("chat.send", bot="box:mini", expected_peer_host=self.params["host"], text="new"))
        ok(await self.first.req("chat.send", bot="box:mini", text="legacy"))
        self.assertEqual([p["text"] for p in received], ["new", "legacy"])
        self.assertFalse(any("expected_peer_host" in p for p in received))

    async def test_a_failed_replacement_preserves_the_working_endpoint_and_its_live_turn(self):
        self.remote_a.clients["mini"].push("message.start", {})
        await self.first.until(lambda es: any(e["event"] == "turn.start" for e in es), 2)
        remote, params = await self.remote("b.example")

        async def refuse(_):
            raise ob.BridgeError("unavailable", "offline")

        remote.bridge.ops["hello"] = refuse
        self.assertFalse((await self.second.req("peers.attach", **params))["ok"])
        ok(await self.first.req("chat.interrupt", bot="box:mini"))
        self.assertEqual(len(self.remote_a.clients["mini"].find("session.interrupt")), 1)
        self.assertFalse(any(e["event"] == "turn.end" for e in self.first.events))

    async def test_detach_revokes_a_pending_replacement(self):
        remote, params = await self.remote("b.example")
        entered, release = self.hold_hello(remote)
        pending = asyncio.create_task(self.first.req("peers.attach", **params))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            ok(await self.second.req("peers.detach", peer="box"))
        finally:
            release.set()
        self.assertFalse((await pending)["ok"])
        self.assertNotIn("box:mini", [r["name"] for r in ok(await self.second.req("bots.list"))["bots"]])
        await self.second.until(lambda _: not remote.bridge.clients and not self.remote_a.bridge.clients, 2)

    async def test_a_late_handshake_cannot_replace_the_new_endpoint_or_keep_an_open_socket(self):
        slow, params = await self.remote("b.example")
        fresh, latest = await self.remote("c.example")
        entered, release = self.hold_hello(slow)
        pending = asyncio.create_task(self.first.req("peers.attach", **params))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            ok(await self.second.req("peers.attach", **latest))
        finally:
            release.set()
        self.assertFalse((await pending)["ok"])
        await self.first.until(lambda _: not slow.bridge.clients and not self.remote_a.bridge.clients, 2)
        ok(await self.first.req("chat.open", bot="box:mini"))
        self.assertEqual(fresh.connects, ["mini"])
        self.assertEqual(slow.connects, [])

    async def test_roster_already_refreshing_a_second_link_cannot_restore_the_first(self):
        other, params = await self.remote("other.example")
        ok(await self.first.req("peers.attach", **{**params, "peer": "other"}))
        entered, release = asyncio.Event(), asyncio.Event()
        real = other.bridge.ops["bots.list"]

        async def hold(params):
            entered.set()
            await release.wait()
            return await real(params)

        other.bridge.ops["bots.list"] = hold
        _, latest = await self.remote("b.example")
        pending = asyncio.create_task(self.first.req("bots.list"))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            ok(await self.second.req("peers.attach", **latest))
        finally:
            release.set()
        rows = ok(await pending)["bots"]
        self.assertEqual([r["host"]["host"] for r in rows if r["name"] == "box:mini"], ["b.example"])

    async def test_forwarded_turn_names_the_host_that_started_it(self):
        await self.remote_a.bridge.emit("turn.start", "mini")
        await self.first.until(lambda es: any(e["event"] == "turn.start" for e in es))
        start = next(e for e in self.first.events if e["event"] == "turn.start")
        self.assertEqual((start["bot"], start.get("peer_host")), ("box:mini", "a.example"))
        ok(await self.second.req("peers.detach", peer="box"))
        await self.first.until(lambda es: any(e["event"] == "turn.end" for e in es))
        end = next(e for e in self.first.events if e["event"] == "turn.end")
        self.assertEqual((end["bot"], end.get("peer_host")), ("box:mini", "a.example"))

    async def test_events_from_a_retired_link_cannot_move_the_new_turn(self):
        _, params = await self.remote("b.example")
        ok(await self.first.req("peers.attach", **params))
        await self.bridge._peer_event(self.link, {"event": "turn.start", "bot": "mini"})
        await self.first.req("hello")
        self.assertFalse(any(e["event"] == "turn.start" for e in self.first.events))

    async def test_late_ack_does_not_restart_the_completed_turn(self):
        async def reply(_):
            await self.remote_a.bridge.emit("turn.start", "mini")
            await self.remote_a.bridge.emit("turn.end", "mini", outcome="done")
            return {}

        self.remote_a.bridge.ops["chat.send"] = reply
        ok(await self.first.req("chat.send", bot="box:mini", text="test"))
        rows = ok(await self.first.req("bots.list"))["bots"]
        self.assertFalse(next(r["running"] for r in rows if r["name"] == "box:mini"))
        ok(await self.first.req("peers.detach", peer="box"))
        self.assertEqual([e["outcome"] for e in self.first.events if e["event"] == "turn.end"], ["done"])

    async def test_an_ack_without_turn_start_is_still_interrupted_when_the_link_goes_away(self):
        ok(await self.first.req("chat.send", bot="box:mini", text="test"))
        ok(await self.first.req("peers.detach", peer="box"))
        self.assertEqual([e["outcome"] for e in self.first.events if e["event"] == "turn.end"], ["interrupted"])

    async def test_a_split_names_its_own_thread_before_the_next_list(self):
        await self.remote_a.bridge.emit("thread.split", "mini", thread="split-1")
        await self.remote_a.bridge.emit("delta", "mini", session="split-1", text="first")
        await self.remote_a.bridge.emit("delta", "mini", session="unrelated", text="hidden")
        await self.remote_a.bridge.emit("bot.status", "mini", status="online")
        await self.first.until(lambda es: any(e["event"] == "thread.split" for e in es), 2)
        ok(await self.first.req("bots.list"))
        self.assertEqual([e["text"] for e in self.first.events if e["event"] == "delta"], ["first"])

    async def test_old_open_result_cannot_replace_the_new_peers_conversation(self):
        entered, release = asyncio.Event(), asyncio.Event()
        real = self.link.call

        async def hold(*args, **kwargs):
            result = await real(*args, **kwargs)
            entered.set()
            await release.wait()
            return result

        self.link.call = hold
        pending = asyncio.create_task(self.first.req("chat.open", bot="box:mini"))
        try:
            await asyncio.wait_for(entered.wait(), 5)
            fresh, params = await self.remote("b.example")
            ok(await self.second.req("peers.attach", **params))
            ok(await self.second.req("chat.open", bot="box:mini"))
        finally:
            release.set()
        result = await pending
        self.assertEqual(fresh.connects, ["mini"])
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "lost")


class PeerRoster(BridgeCase):
    async def test_bots_list_asks_every_peer_at_once(self):
        """Each peer's own roster call is bounded by PEER_LIST_TIMEOUT; asked one after another they added up."""
        asked: list[str] = []
        both = asyncio.Event()

        class Link:
            def __init__(self, peer):
                self.peer, self.label, self.host, self.connected = peer, peer, f"{peer}.lan", True
                self.rows, self.running = [], set()

            async def call(self, op, params, timeout=None):
                asked.append(self.peer)
                if len(asked) == 2:
                    both.set()
                await asyncio.wait_for(both.wait(), 5)  # one asked alone waits here for the other
                return {"bots": []}

            async def close(self):
                pass

        async with Env() as env:
            env.bridge.peers.update(a=Link("a"), b=Link("b"))
            s = await self.open(env)
            r = await s.req("bots.list")
            self.assertTrue(r["ok"], r)
            self.assertEqual(sorted(asked), ["a", "b"])
