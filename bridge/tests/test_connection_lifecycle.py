"""Request ownership survives a disconnect. Live node subscriptions belong to one socket (BOUNDARY rule 98)."""
from __future__ import annotations

import asyncio
import json
import sys
import threading
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_bridge import BridgeCase, Env, GatewayClientError, GatewayRPCError, Session, ob  # noqa: E402


class FrameAdmission(BridgeCase):
    async def test_detaching_does_not_change_the_role_of_an_admitted_frame(self):
        class Socket:
            def __init__(self, role):
                self.request_headers = {"x-omher-client": role}

            async def __aiter__(self):
                yield json.dumps({"id": "test", "op": "probe"})

        async with Env() as env:
            bridge = env.bridge
            observed = asyncio.Queue()

            async def probe(_):
                return {}

            async def capture(ws, response):
                observed.put_nowait(response.get("error", {}).get("code", "ok"))

            bridge.PHONE_REFUSED_OPS = frozenset({"probe"})
            bridge.ops["probe"] = probe
            with patch.object(bridge, "_send", new=capture):
                for role, expected in (("phone", "forbidden"), ("desktop", "ok")):
                    await bridge._handler(Socket(role))
                    self.assertEqual(await asyncio.wait_for(observed.get(), 2), expected)


class NodeStream(BridgeCase):
    op = "runs.node_session_sub"
    params = dict(sub_id="watch", ref="codex:abc", poll_s=0.15)

    async def asyncSetUp(self):
        self.env = env = await self.enterAsyncContext(Env())
        self.bridge = env.bridge
        self.viewer = await self.open(env)

    async def test_only_the_subscriber_gets_text_then_silent_completion_and_model_change(self):
        other = await self.open(self.env)
        reads = 0

        def read(*args, **kwargs):
            nonlocal reads
            reads += 1
            return {"session": dict(ref="codex:abc", state="done" if reads >= 3 else "running",
                                    model="two" if reads >= 4 else "one",
                                    items=[dict(type="assistant", text="a" if reads == 1 else "ab")])}

        with patch.object(self.bridge.node_sessions, "read", new=read):
            initial = await self.viewer.req(self.op, **self.params)
            self.assertTrue(initial["result"]["subscribed"])
            self.assertEqual(initial["result"]["session"]["items"][0]["text"], "a")
            await other.req(self.op, action="unsubscribe", sub_id="watch")
            await self.viewer.until(lambda events: len(events) >= 3, 3)
            await self.viewer.req(self.op, action="unsubscribe", sub_id="watch")
            await other.req("hello")
        self.assertEqual(other.events, [])
        self.assertEqual([(e["event"], e["sub_id"], e["seq"], e["state"], e["model"]) for e in self.viewer.events],
                         [("runs.conversation_delta", "watch", 1, "running", "one"),
                          ("runs.conversation_delta", "watch", 2, "done", "one"),
                          ("runs.conversation_delta", "watch", 3, "done", "two")])
        self.assertEqual(self.viewer.events[0]["ops"], [{"op": "append_text", "index": 0, "chunk": "b", "ts": None}])
        self.assertEqual([e["ops"] for e in self.viewer.events[1:]], [[], []])
        self.assertFalse(self.bridge._node_subs)

    async def test_unsubscribe_revokes_a_pending_first_read(self):
        entered, release = threading.Event(), threading.Event()

        def read(*args, **kwargs):
            entered.set()
            self.assertTrue(release.wait(5))
            return {"session": None}

        with patch.object(self.bridge.node_sessions, "read", new=read):
            pending = asyncio.create_task(self.viewer.req(self.op, **self.params))
            try:
                self.assertTrue(await asyncio.to_thread(entered.wait, 2))
                reply = await self.viewer.req(self.op, action="unsubscribe", sub_id="watch")
                self.assertFalse(reply["result"]["subscribed"])
            finally:
                release.set()
            self.assertFalse((await pending)["result"]["subscribed"])
        self.assertFalse(self.bridge._node_subs)

    async def test_invalid_interval_is_refused_before_acknowledgement(self):
        with patch.object(self.bridge.node_sessions, "read", return_value={"session": None}):
            reply = await self.viewer.req(self.op, sub_id="watch", ref="codex:abc", poll_s="bad")
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"]["code"], "bad_request")
        self.assertFalse(self.bridge._node_subs)

    async def test_one_socket_cannot_accumulate_unbounded_polls_or_consume_another_sockets_limit(self):
        other = await self.open(self.env)
        with patch.object(ob, "UI_INFLIGHT_MAX", 1), patch.object(
            self.bridge.node_sessions, "read", return_value={"session": None}
        ):
            self.assertTrue((await self.viewer.req(self.op, **self.params))["ok"])
            self.assertTrue((await self.viewer.req(self.op, **self.params))["ok"])
            denied = await self.viewer.req(self.op, sub_id="two", ref="codex:abc")
            self.assertFalse(denied["ok"])
            self.assertEqual(denied["error"]["code"], "busy")
            self.assertTrue((await other.req(self.op, **self.params))["ok"])
            await self.viewer.ws.close()
            await other.until(lambda _: len(self.bridge._node_subs) == 1, 2)
            await other.req(self.op, sub_id="watch", action="unsubscribe")
            self.assertFalse(self.bridge._node_subs)


class GatewayGeneration(BridgeCase):
    async def asyncSetUp(self):
        self.env = env = await self.enterAsyncContext(Env())
        self.first, self.second = await self.open(env), await self.open(env)
        self.assertTrue((await self.first.req("chat.open", bot="kami"))["ok"])
        self.gateway = env.clients["kami"]

    async def test_old_create_cannot_publish_its_main_id_after_renaming(self):
        entered, release = asyncio.Event(), asyncio.Event()
        self.gateway.bot_chat = False
        self.gateway.answers["session.create"] = dict(session_id="previous-runtime", stored_session_id="previous")
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "session.mutate":
                entered.set()
                await release.wait()
            return await rpc(method, **params)

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.first.req("chat.open", bot="kami"))
        try:
            await asyncio.wait_for(entered.wait(), 5)
            self.env.ready.add("kami")
            self.gateway.events.put_nowait(GatewayClientError("disconnected"))
            await self.second.until(lambda es: any(e.get("status") == "offline" for e in es), 5)
            self.assertTrue((await self.second.req("thread.list", bot="kami"))["ok"])
        finally:
            release.set()
        stale = await pending
        self.assertTrue((await self.second.req("chat.send", bot="kami", text="new"))["ok"])
        current = self.env.clients["kami"]
        self.assertEqual([x["session_id"] for x in current.find("prompt.submit")], ["rt-main"])
        self.assertFalse(stale["ok"])

    async def test_old_discovery_cannot_reconnect_after_a_second_loss(self):
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold(_):
            if not entered.is_set():
                entered.set()
                await release.wait()
                return "previous-owner"
            return "current-owner"

        with patch.object(self.env.bridge, "gateway_probe", new=hold), patch.object(
            ob, "RECOVER_POLL", (0.01, 0.01)
        ), patch.object(ob, "OFFLINE_COOLDOWN", 0):
            self.gateway.events.put_nowait(GatewayClientError("first"))
            try:
                await asyncio.wait_for(entered.wait(), 5)
                self.assertTrue((await self.second.req("thread.list", bot="kami"))["ok"])
                self.env.clients["kami"].events.put_nowait(GatewayClientError("second"))
                await self.second.until(lambda es: sum(e.get("status") == "offline" for e in es) == 2, 5)
            finally:
                release.set()
            await self.second.until(lambda es: sum(e["event"] == "bot.restarted" for e in es) == 2, 5)
        self.assertEqual(self.env.endpoints, [None, None, "current-owner"])

    async def test_old_call_failure_cannot_disconnect_the_replacement(self):
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold(*args, **kwargs):
            entered.set()
            await release.wait()
            raise GatewayClientError("old connection closed")

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.first.req("chat.btw", bot="kami", text="side question"))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            self.env.ready.add("kami")
            self.gateway.events.put_nowait(GatewayClientError("disconnected"))
            await self.second.until(lambda es: any(e.get("status") == "offline" for e in es), 2)
            self.assertTrue((await self.second.req("chat.open", bot="kami"))["ok"])
            current = self.env.clients["kami"]
            self.assertIsNot(current, self.gateway)
        finally:
            release.set()
        self.assertFalse((await pending)["ok"])
        self.assertTrue((await self.second.req("chat.send", bot="kami", text="to new connection"))["ok"])
        self.assertEqual(len(current.find("prompt.submit")), 1)
        self.assertEqual(self.env.connects, ["kami", "kami"])

    async def test_old_cleanup_finishes_without_ending_the_new_turn_or_publishing_offline(self):
        entered, release = asyncio.Event(), asyncio.Event()

        async def closing():
            entered.set()
            await asyncio.wait_for(release.wait(), 5)

        self.gateway.push("message.start", dict(id="old"))
        await self.second.until(lambda es: any(e["event"] == "turn.start" for e in es), 2)
        conn = self.env.bridge.conns["kami"]
        pump = conn.pump
        conn.stack.push_async_callback(closing)
        self.gateway.events.put_nowait(GatewayClientError("disconnected"))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            self.assertTrue((await self.second.req("chat.open", bot="kami"))["ok"])
            self.env.clients["kami"].push("message.start", dict(id="new"))
            await self.second.until(lambda es: sum(e["event"] == "turn.start" for e in es) == 2, 2)
        finally:
            release.set()
        await asyncio.wait_for(pump, 2)
        await self.second.req("hello")
        events = self.second.events
        self.assertEqual([e["status"] for e in events if e["event"] == "bot.status"][-1], "online")
        self.assertEqual([e["event"] for e in events if e["event"].startswith("turn.")],
                         ["turn.start", "turn.end", "turn.start"])
        self.assertTrue(conn.in_turn)
        self.assertFalse(conn.lost)

    async def test_phone_queued_main_send_must_identify_the_opened_history(self):
        async with ob._connect_loopback(self.env.url(), additional_headers={"X-Omher-Client": "phone"}) as socket:
            phone = Session(socket)
            self.addCleanup(phone.task.cancel)
            pending = await self.outbox_target()
            for omitted in ("expected_history_id", "expected_session_id"):
                old = {key: value for key, value in pending.items() if key != omitted}
                result = await phone.req("chat.send", **old)
                self.assertFalse(result["ok"])
                self.assertEqual(result["error"]["code"], "changed")
            self.assertEqual(self.gateway.find("prompt.submit"), [])
            self.assertTrue((await phone.req("chat.send", **pending))["ok"])
            self.assertEqual(len(self.gateway.find("prompt.submit")), 1)

    async def test_old_phone_must_reload_before_clearing_and_cannot_reuse_a_confirmation(self):
        async with ob._connect_loopback(self.env.url(), additional_headers={"X-Omher-Client": "phone"}) as socket:
            phone = Session(socket)
            self.addCleanup(phone.task.cancel)
            view = (await phone.req("chat.open", bot="kami"))["result"]
            for params in ({}, {"expected_session_id": view["session_id"]}):
                self.assertEqual((await phone.req("chat.clear", bot="kami", **params))["error"]["code"], "changed")
            self.assertEqual(self.gateway.find("session.mutate"), [])
            target = dict(bot="kami", expected_session_id=view["session_id"], expected_clear_version=view["clear_version"])
            self.assertTrue((await phone.req("chat.clear", **target))["ok"])
            self.assertEqual((await phone.req("chat.clear", **target))["error"]["code"], "changed")
            self.assertEqual(len(self.gateway.find("session.mutate")), 1)

    async def clear_target(self):
        view = (await self.first.req("chat.open", bot="kami"))["result"]
        return dict(bot="kami", expected_session_id=view["session_id"], expected_clear_version=view["clear_version"])

    async def outbox_target(self):
        view = (await self.second.req("chat.open", bot="kami"))["result"]
        return dict(bot="kami", queued=True, text="offline", expected_session_id=view["session_id"],
                    expected_history_id=view.get("history_id", "missing"))

    async def test_an_outbox_item_survives_an_append_but_not_a_same_session_reset(self):
        original = await self.outbox_target()
        self.gateway.revision += 1
        self.assertEqual(await self.outbox_target(), original)
        self.assertTrue((await self.first.req("chat.clear", **await self.clear_target()))["ok"])
        current = await self.outbox_target()
        self.assertEqual(current["expected_session_id"], original["expected_session_id"])
        for value in (original["expected_history_id"], None, "", 3):
            old = {**original, "expected_history_id": value}
            self.assertEqual((await self.second.req("chat.send", **old))["error"]["code"], "changed")
        self.assertNotEqual(current["expected_history_id"], original["expected_history_id"])
        self.assertTrue((await self.second.req("chat.send", **current))["ok"])
        self.assertEqual([p["text"] for p in self.gateway.find("prompt.submit")], ["offline"])

    async def test_a_clear_during_outbox_preparation_blocks_gateway_submission(self):
        original, target = await self.outbox_target(), await self.clear_target()

        async def reset(_):
            self.assertTrue((await self.first.req("chat.clear", **target))["ok"])

        with patch.object(self.env.bridge, "_probe_clarify_batch", side_effect=reset):
            sent = await self.second.req("chat.send", **original)
        self.assertEqual(self.gateway.find("prompt.submit"), [])
        self.assertEqual(sent["error"]["code"], "changed")

    async def test_a_clear_during_steer_preparation_cannot_steer_a_later_turn(self):
        original, target = await self.outbox_target(), await self.clear_target()
        del original["queued"]

        async def reset(*args):
            self.assertTrue((await self.first.req("chat.clear", **target))["ok"])
            return 2

        with patch.object(self.env.bridge, "_generation", side_effect=reset):
            sent = await self.second.req("chat.steer", **original)
        self.assertEqual(self.gateway.find("session.steer"), [])
        self.assertEqual(sent["error"]["code"], "changed")

    async def test_an_upload_finishing_after_a_clear_cannot_stage_a_new_attachment(self):
        original, target = await self.outbox_target(), await self.clear_target()
        del original["queued"], original["text"]
        rpc = self.gateway.rpc

        async def reset(method, **params):
            if method == "image.attach_bytes":
                self.assertTrue((await self.first.req("chat.clear", **target))["ok"])
                return {"path": "earlier.png", "mime": "image/png"}
            return await rpc(method, **params)

        self.gateway.rpc = reset
        attached = await self.second.req("chat.attach", **original, kind="image", name="earlier.png", data_base64="iVBO")
        self.assertFalse(attached["ok"], attached)
        self.assertEqual(attached["error"]["code"], "changed")

    async def test_no_outbox_delivery_during_reset_or_after_its_receipt_was_lost(self):
        original, target = await self.outbox_target(), await self.clear_target()
        entered, release = asyncio.Event(), asyncio.Event()

        async def uncertain(*args, **kwargs):
            entered.set()
            await release.wait()
            raise ob.BridgeError("timeout", "reply lost")

        with patch.object(self.env.bridge, "_mutate_session", side_effect=uncertain):
            pending = asyncio.create_task(self.first.req("chat.clear", **target))
            try:
                await asyncio.wait_for(entered.wait(), 2)
                sent = await self.second.req("chat.send", **original)
            finally:
                release.set()
                result = await pending
        self.assertEqual(result["error"]["code"], "timeout")
        self.assertEqual(sent["error"]["code"], "changed")
        self.assertNotEqual(original, await self.outbox_target())
        self.assertEqual((await self.second.req("chat.send", **original))["error"]["code"], "changed")
        self.assertEqual(self.gateway.find("prompt.submit"), [])

    async def test_only_a_confirmed_clear_marks_the_replaced_history_for_every_reader(self):
        target = await self.clear_target()
        self.assertTrue((await self.first.req("chat.clear", **target))["ok"])
        async def read():
            return (await self.second.req("chat.open", bot="kami"))["result"]

        seen = (await read())["last_clear_id"]
        self.assertTrue(seen)
        self.gateway.revision += 1
        self.assertEqual((await read())["last_clear_id"], seen)
        self.assertFalse((await self.first.req("chat.clear", **target))["ok"])
        self.assertEqual((await read())["last_clear_id"], seen)
        self.assertTrue((await self.first.req("chat.clear", **await self.clear_target()))["ok"])
        self.assertNotEqual((await read())["last_clear_id"], seen)

    async def test_uncertain_clear_retires_a_snapshot_already_in_flight(self):
        target = await self.clear_target()
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "session.resume":
                entered.set()
                await release.wait()
            if method == "session.mutate":
                raise ob.BridgeError("timeout", "reply lost")
            return await rpc(method, **params)

        self.gateway.rpc = hold
        before = asyncio.create_task(self.second.req("chat.open", bot="kami"))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            result = await self.first.req("chat.clear", **target)
        finally:
            release.set()
        stale = await before
        self.assertEqual(result["error"]["code"], "timeout")
        self.assertFalse(stale["ok"])
        self.assertEqual(stale["error"]["code"], "changed")
        fresh = await self.first.req("chat.open", bot="kami")
        self.assertTrue(fresh["ok"])
        self.assertFalse(fresh["result"].get("last_clear_id"))

    async def test_clear_uses_the_viewed_revision_once_even_when_a_read_moves_it(self):
        self.gateway.resume_bumps = True
        target = await self.clear_target()
        revision = self.gateway.revision
        first, second = await asyncio.gather(self.first.req("chat.clear", **target), self.second.req("chat.clear", **target))
        self.assertEqual(sorted(r["ok"] for r in (first, second)), [False, True])
        self.assertEqual(next(r for r in (first, second) if not r["ok"])["error"]["code"], "changed")
        self.assertEqual([(m["operation"], m["expected_revision"], m["expected_generation"])
                          for m in self.gateway.find("session.mutate")], [("reset", revision, 3)])

    async def test_new_answer_on_another_screen_cancels_the_old_clear(self):
        target = await self.clear_target()
        self.assertTrue((await self.second.req("chat.send", bot="kami", text="new prompt"))["ok"])
        self.gateway.push("message.start", {}, execution_generation=4)
        await self.first.until(lambda es: any(e["event"] == "turn.start" for e in es))
        self.gateway.push("message.complete", {"text": "fresh answer", "status": "complete"}, execution_generation=4)
        await self.first.until(lambda es: any(e["event"] == "turn.end" for e in es))
        self.gateway.revision += 1
        self.assertEqual((await self.first.req("chat.clear", **target))["error"]["code"], "changed")
        self.assertEqual(self.gateway.find("session.mutate"), [])
        fresh = await self.clear_target()
        self.assertNotEqual(target, fresh)
        self.assertTrue((await self.first.req("chat.clear", **fresh))["ok"])
        self.assertEqual(len(self.gateway.find("session.mutate")), 1)

    async def test_other_readers_share_unchanged_views_but_cannot_upgrade_a_confirmation(self):
        original = await self.clear_target()
        self.assertEqual(await self.clear_target(), original)
        self.gateway.revision += 1
        current = await self.clear_target()
        self.assertNotEqual(original, current)
        for version in (original["expected_clear_version"], "", None, 1):
            target = {**original, "expected_clear_version": version}
            self.assertEqual((await self.first.req("chat.clear", **target))["error"]["code"], "changed")
        self.assertEqual(self.gateway.find("session.mutate"), [])
        self.assertTrue((await self.second.req("chat.clear", **current))["ok"])

    async def test_clear_never_retries_with_a_fresher_gateway_revision(self):
        target = await self.clear_target()

        def advance(_):
            raise GatewayRPCError("revision_conflict", dict(revision=8, execution_generation=4))

        self.gateway.answers["session.mutate"] = advance
        result = await self.first.req("chat.clear", **target)
        self.assertEqual(result["error"]["code"], "revision_conflict")
        self.assertEqual((await self.second.req("chat.clear", **target))["error"]["code"], "changed")
        self.assertEqual(len(self.gateway.find("session.mutate")), 1)

    async def test_reconnecting_the_same_main_id_does_not_restore_confirmations(self):
        target = await self.clear_target()
        pending = await self.outbox_target()
        self.env.ready.add("kami")
        self.gateway.events.put_nowait(GatewayClientError("disconnected"))
        await self.second.until(lambda es: any(e.get("status") == "offline" for e in es), 2)
        fresh = await self.clear_target()
        self.assertEqual(target["expected_session_id"], fresh["expected_session_id"])
        self.assertNotEqual(target, fresh)
        self.assertNotEqual(pending, await self.outbox_target())
        self.assertEqual((await self.second.req("chat.send", **pending))["error"]["code"], "changed")
        self.assertEqual(self.env.clients["kami"].find("prompt.submit"), [])
        self.assertEqual((await self.first.req("chat.clear", **target))["error"]["code"], "changed")
        self.assertEqual(self.env.clients["kami"].find("session.mutate"), [])

    async def test_busy_main_lock_has_a_bounded_clear_wait(self):
        conn = self.env.bridge.conns["kami"]
        self.env.bridge.read_rpc_timeout = 0.02
        async with conn.main_lock:
            result = await asyncio.wait_for(self.first.req("chat.clear", bot="kami"), 2)
        self.assertEqual(result["error"]["code"], "timeout")
        self.assertEqual(self.gateway.find("session.mutate"), [])

    async def test_clear_does_not_retry_against_a_different_revision_or_generation(self):
        for generation in (3, 4):
            with self.subTest(generation=generation):
                attempts = []

                def reset(params):
                    attempts.append(params["expected_generation"])
                    if len(attempts) == 1:
                        raise GatewayRPCError("revision_conflict", dict(revision=8, execution_generation=generation))
                    return {}

                self.gateway.answers["session.mutate"] = reset
                reply = await self.first.req("chat.clear", bot="kami")
                self.assertEqual(attempts, [3])
                self.assertFalse(reply["ok"])
                self.assertEqual(reply["error"]["code"], "revision_conflict")

    async def test_clear_checks_the_gateway_turn_again_after_resume(self):
        self.gateway.answers["session.resume"] = dict(running=True, execution_generation=4, revision=8)
        reply = await self.first.req("chat.clear", bot="kami")
        self.assertEqual(self.gateway.find("session.mutate"), [])
        self.assertEqual(reply["error"]["code"], "busy")

    async def test_a_submit_while_clear_reads_the_chat_prevents_the_reset_before_turn_start(self):
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "session.resume":
                entered.set()
                await release.wait()
            return await rpc(method, **params)

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.first.req("chat.clear", bot="kami"))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            self.assertTrue((await self.second.req("chat.send", bot="kami", text="new message"))["ok"])
        finally:
            release.set()
        result = await pending
        self.assertEqual(self.gateway.find("session.mutate"), [])
        self.assertEqual(result["error"]["code"], "changed")

    async def test_a_pending_submit_blocks_clear_until_it_is_rejected(self):
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "prompt.submit":
                entered.set()
                await release.wait()
                raise GatewayRPCError("busy")
            return await rpc(method, **params)

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.first.req("chat.send", bot="kami", text="new message"))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            result = await self.second.req("chat.clear", bot="kami")
        finally:
            release.set()
        self.assertFalse((await pending)["ok"])
        self.assertEqual(self.gateway.find("session.mutate"), [])
        self.assertEqual(result["error"]["code"], "busy")
        self.assertTrue((await self.second.req("chat.clear", bot="kami"))["ok"])
