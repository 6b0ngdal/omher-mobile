"""Folder and thread actions must retain their original target across viewers and reconnects (BOUNDARY rule 3)."""
from __future__ import annotations

import asyncio
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_bridge import BridgeCase, Env, GatewayClientError, GatewayRPCError, ob  # noqa: E402
from test_threads import ThreadEnv, ok  # noqa: E402


class FolderLifecycle(BridgeCase):
    async def asyncSetUp(self):
        self.env = env = await self.enterAsyncContext(Env())
        self.first, self.second = await self.open(env), await self.open(env)
        self.cwd = self.enterContext(tempfile.TemporaryDirectory())
        self.row = ok(await self.first.req("folder.open", bot="kami", cwd=self.cwd))
        self.gateway = env.clients["kami"]

    async def close(self):
        return await self.first.req("folder.close", bot="kami", session=self.row["session"])

    async def resume(self):
        title = self.gateway.find("session.create")[0]["title"]
        with patch.object(ob, "read_session_title", return_value=(title, self.cwd)):
            return await self.second.req("folder.resume", bot="kami", stored=self.row["stored"], cwd=self.cwd)

    async def test_detach_legacy_fallback_cannot_close_a_replacement_gateway_session(self):
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "session.detach":
                entered.set()
                await release.wait()
                raise GatewayRPCError("unknown_method")
            return await rpc(method, **params)

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.close())
        try:
            await asyncio.wait_for(entered.wait(), 5)
            self.env.ready.add("kami")
            self.gateway.events.put_nowait(GatewayClientError("disconnected"))
            await self.second.until(lambda es: any(e.get("status") == "offline" for e in es), 5)
            ok(await self.second.req("thread.list", bot="kami"))
        finally:
            release.set()
        self.assertFalse((await pending)["ok"])
        self.assertEqual(self.env.clients["kami"].find("session.close"), [])

    async def test_resume_cannot_make_a_folder_handle_control_the_main_runtime(self):
        main = ok(await self.first.req("chat.open", bot="kami"))["session_id"]
        self.gateway.answers["session.resume"] = dict(session_id=main, stored_session_id=self.row["stored"],
                                                        subscription_id="wrong")
        resumed = await self.resume()
        self.assertFalse(resumed["ok"])
        ok(await self.close())
        self.assertEqual([x["session_id"] for x in self.gateway.find("session.detach")], ["rt-folder-0"])

    async def test_close_retries_the_original_subscription_after_a_refusal(self):
        self.gateway.answers["session.detach"] = GatewayRPCError("busy")
        self.assertEqual((await self.close())["error"]["code"], "busy")
        del self.gateway.answers["session.detach"]
        ok(await self.close())
        self.assertEqual([x["subscription_id"] for x in self.gateway.find("session.detach")],
                         ["sub-folder-0", "sub-folder-0"])

    async def test_close_uses_the_subscription_for_the_resumed_runtime(self):
        self.gateway.answers["session.resume"] = dict(session_id="renewed", stored_session_id=self.row["stored"],
                                                        subscription_id="new-sub")
        self.assertEqual(ok(await self.resume())["session"], self.row["session"])
        ok(await self.close())
        self.assertEqual(self.gateway.find("session.detach"),
                         [dict(session_id="renewed", subscription_id="new-sub", end_reason="omher_close")])

    async def test_close_refuses_new_sends_but_delivers_the_existing_turn_until_detached(self):
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "session.detach":
                entered.set()
                await release.wait()
            return await rpc(method, **params)

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.close())
        try:
            await asyncio.wait_for(entered.wait(), 2)
            denied = await self.second.req("chat.send", bot="kami", session=self.row["session"], text="late")
            self.gateway.push("message.start", {}, sid="rt-folder-0")
            await self.second.until(lambda es: any(e["event"] == "turn.start" for e in es), 2)
        finally:
            release.set()
        ok(await pending)
        self.assertEqual(denied["error"]["code"], "busy")
        self.assertEqual(self.gateway.find("prompt.submit"), [])

    async def test_a_late_resume_must_not_reinstall_a_lost_runtime(self):
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "session.resume":
                entered.set()
                await release.wait()
                return dict(session_id="stale", stored_session_id=self.row["stored"], subscription_id="stale-sub")
            return await rpc(method, **params)

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.resume())
        try:
            await asyncio.wait_for(entered.wait(), 2)
            self.env.ready.add("kami")
            self.gateway.events.put_nowait(GatewayClientError("disconnected"))
            await self.first.until(lambda es: any(e["event"] == "folder.closed" for e in es), 2)
            ok(await self.first.req("chat.open", bot="kami"))
        finally:
            release.set()
        self.assertFalse((await pending)["ok"])
        self.assertFalse((await self.close())["ok"])
        self.assertEqual(self.env.clients["kami"].find("session.detach"), [])


class ThreadLifecycle(BridgeCase):
    async def asyncSetUp(self):
        self.env = env = await self.enterAsyncContext(ThreadEnv())
        self.first, self.second = await self.open(env), await self.open(env)
        ok(await self.first.req("chat.open", bot="kami"))
        self.gateway = env.clients["kami"]

    async def test_thread_archive_never_detaches_a_previous_runtime_subscription(self):
        tid = ok(await self.first.req("thread.create", bot="kami", title="first"))["thread"]
        rpc = self.gateway.rpc

        async def resume(method, **params):
            result = await rpc(method, **params)
            if method == "session.resume":
                result["session_id"] = "renewed"
            return result

        self.gateway.rpc = resume
        ok(await self.first.req("thread.open", bot="kami", thread=tid))
        ok(await self.second.req("thread.remove", bot="kami", thread=tid))
        self.assertEqual(self.gateway.find("session.detach"), [])

    async def test_old_submit_receipt_cannot_trigger_a_rename_on_the_replacement_gateway(self):
        tid = ok(await self.first.req("thread.create", bot="kami"))["thread"]
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            result = await rpc(method, **params)
            if method == "prompt.submit":
                entered.set()
                await release.wait()
            return result

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.first.req("chat.send", bot="kami", session=tid, text="name me"))
        try:
            await asyncio.wait_for(entered.wait(), 5)
            self.gateway.events.put_nowait(GatewayClientError("disconnected"))
            await self.second.until(lambda es: any(e.get("status") == "offline" for e in es), 5)
            with patch.object(ob, "OFFLINE_COOLDOWN", 0):
                ok(await self.second.req("thread.list", bot="kami"))
        finally:
            release.set()
        acknowledged = ok(await pending)
        self.assertEqual(self.gateway.find("prompt.submit")[0]["input_id"], acknowledged["input_id"])
        self.assertEqual(self.env.clients["kami"].find("session.mutate"), [])

    async def test_an_archive_conflict_must_not_replay_on_a_replacement_gateway(self):
        tid = ok(await self.first.req("thread.create", bot="kami", title="first"))["thread"]
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "session.mutate" and params["operation"] == "archive":
                entered.set()
                await release.wait()
                raise GatewayRPCError("revision_conflict", dict(revision=2))
            return await rpc(method, **params)

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.first.req("thread.remove", bot="kami", thread=tid))
        try:
            await asyncio.wait_for(entered.wait(), 5)
            self.gateway.events.put_nowait(GatewayClientError("disconnected"))
            await self.second.until(lambda es: any(e.get("status") == "offline" for e in es), 5)
            with patch.object(ob, "OFFLINE_COOLDOWN", 0):
                ok(await self.second.req("thread.list", bot="kami"))
        finally:
            release.set()
        result = await pending
        self.assertEqual(self.env.clients["kami"].find("session.mutate"), [])
        self.assertFalse(result["ok"])
        self.assertFalse(self.env.store.rows[tid]["archived"])

    async def test_folder_close_cannot_detach_a_thread(self):
        thread = ok(await self.first.req("thread.create", bot="kami", title="first"))["thread"]
        reply = await self.second.req("folder.close", bot="kami", session=thread)
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"]["code"], "not_found")
        self.assertEqual(self.gateway.find("session.detach"), [])
        ok(await self.first.req("chat.send", bot="kami", session=thread, text="still attached"))

    async def test_an_explicit_archive_retires_a_live_thread_without_closing_other_chats(self):
        tid = ok(await self.first.req("thread.create", bot="kami", title="first"))["thread"]
        other = ok(await self.first.req("thread.create", bot="kami", title="other"))["thread"]
        self.gateway.push("message.start", {}, sid="rt-" + tid)
        await self.first.until(lambda es: any(e["event"] == "turn.start" for e in es), 2)
        rpc = self.gateway.rpc

        async def list_both(method, **params):
            if method == "session.list":
                return dict(sessions=[dict(id=tid, title="omher · first", archived=int("scope" in params))])
            return await rpc(method, **params)

        self.gateway.rpc = list_both
        rows = ok(await self.second.req("thread.list", bot="kami"))["threads"]
        self.assertEqual([r["thread"] for r in rows], [other])
        self.assertEqual((await self.first.req("thread.open", bot="kami", thread=tid))["error"]["code"], "not_found")
        self.assertFalse((await self.second.req("chat.send", bot="kami", session=tid, text="stale"))["ok"])
        ok(await self.first.req("chat.send", bot="kami", session=other, text="live"))
        self.assertEqual([p["session_id"] for p in self.gateway.find("prompt.submit")], ["rt-" + other])
        self.assertEqual([e["thread"] for e in self.second.events if e["event"] == "thread.removed"], [tid])
        self.assertEqual(self.gateway.find("session.interrupt"), [])

    async def test_parallel_creates_share_the_limit_even_before_a_session_exists(self):
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "session.create" and not entered.is_set():
                entered.set()
                await release.wait()
            return await rpc(method, **params)

        self.gateway.rpc = hold
        with patch.object(ob, "MAX_THREADS", 1):
            pending = asyncio.create_task(self.first.req("thread.create", bot="kami", title="first"))
            try:
                await asyncio.wait_for(entered.wait(), 2)
                second = await asyncio.wait_for(self.second.req("thread.create", bot="kami", title="second"), 2)
            finally:
                release.set()
            tid = ok(await pending)["thread"]
            self.assertFalse(second["ok"])
            self.assertEqual(second["error"]["code"], "bad_request")
            self.assertEqual(list(self.env.store.rows), [tid])
            ok(await self.first.req("thread.open", bot="kami", thread=tid))

    async def seed_unattached(self):
        tid = "stored-th-9"
        self.env.store.rows[tid] = dict(id=tid, title="omher · saved", started_at=2, message_count=1,
                                       saved=True, archived=False)
        rows = ok(await self.first.req("thread.list", bot="kami"))["threads"]
        self.assertIn(tid, [row["thread"] for row in rows])
        return tid

    async def test_opening_a_stored_thread_counts_against_the_same_live_limit(self):
        with patch.object(ob, "MAX_THREADS", 1):
            ok(await self.first.req("thread.create", bot="kami", title="first"))
            tid = await self.seed_unattached()
            reply = await self.second.req("thread.open", bot="kami", thread=tid)
            self.assertFalse(reply["ok"])
            self.assertEqual(reply["error"]["code"], "bad_request")
            self.assertFalse(any(r["session_id"] == tid for r in self.gateway.find("session.resume")))

    async def test_complete_omission_of_a_stored_thread_retires_its_attachment(self):
        tid = await self.seed_unattached()
        ok(await self.first.req("thread.open", bot="kami", thread=tid))
        self.env.store.rows[tid]["archived"] = True
        self.assertEqual(ok(await self.second.req("thread.list", bot="kami"))["threads"], [])
        self.assertFalse((await self.first.req("chat.send", bot="kami", session=tid, text="stale"))["ok"])

    async def test_a_failed_open_returns_its_slot(self):
        tid = await self.seed_unattached()
        rpc = self.gateway.rpc

        async def refuse(method, **params):
            if method == "session.resume":
                raise GatewayRPCError("not_found")
            return await rpc(method, **params)

        self.gateway.rpc = refuse
        with patch.object(ob, "MAX_THREADS", 1):
            self.assertFalse((await self.first.req("thread.open", bot="kami", thread=tid))["ok"])
            ok(await self.first.req("thread.create", bot="kami", title="other"))

    async def test_archive_expires_an_inflight_answer_once_with_uncertain_outcome(self):
        tid = ok(await self.first.req("thread.create", bot="kami", title="first"))["thread"]
        self.gateway.push("approval.request", dict(prompt_id="check", command="example"),
                          sid="rt-" + tid, execution_generation=2)
        await self.first.until(lambda es: any(e["event"] == "approval.request" for e in es), 5)
        rid = next(e["request_id"] for e in self.first.events if e["event"] == "approval.request")
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "approval.respond":
                entered.set()
                await release.wait()
                raise GatewayRPCError("unavailable")
            return await rpc(method, **params)

        self.gateway.rpc = hold
        answer = asyncio.create_task(self.first.req("approval.respond", bot="kami", session=tid,
                                                    request_id=rid, choice="once"))
        try:
            await asyncio.wait_for(entered.wait(), 5)
            ok(await self.second.req("thread.remove", bot="kami", thread=tid))
        finally:
            release.set()
        self.assertFalse((await answer)["ok"])
        self.assertEqual([(e["request_id"], e["reason"], e.get("outcome")) for e in self.first.events
                          if e["event"] == "prompt.expired"], [(rid, "cancelled", "uncertain")])

    async def test_failed_archive_keeps_a_waiting_question(self):
        tid = ok(await self.first.req("thread.create", bot="kami", title="first"))["thread"]
        self.gateway.push("approval.request", dict(prompt_id="check", command="example"),
                          sid="rt-" + tid, execution_generation=2)
        await self.first.until(lambda es: any(e["event"] == "approval.request" for e in es), 2)
        rpc = self.gateway.rpc

        async def refuse(method, **params):
            if method == "session.mutate":
                raise GatewayRPCError("busy")
            return await rpc(method, **params)

        self.gateway.rpc = refuse
        self.assertFalse((await self.first.req("thread.remove", bot="kami", thread=tid))["ok"])
        self.assertFalse([e for e in self.first.events if e["event"] == "prompt.expired"])
        self.assertTrue(ok(await self.first.req("thread.list", bot="kami"))["threads"][0]["needs"])

    async def test_old_create_retry_cannot_reopen_an_archived_session(self):
        params = dict(bot="kami", title="first", key="press1")
        tid = ok(await self.first.req("thread.create", **params))["thread"]
        ok(await self.second.req("thread.remove", bot="kami", thread=tid))
        retry = await self.first.req("thread.create", **params)
        self.assertFalse(retry["ok"])
        self.assertEqual(list(self.env.store.rows), [tid])
        self.assertFalse((await self.first.req("chat.send", bot="kami", session=tid, text="stale"))["ok"])

    async def test_only_a_restored_stored_row_can_override_archive_on_a_stale_live_owner(self):
        tid = await self.seed_unattached()
        ok(await self.first.req("thread.remove", bot="kami", thread=tid))
        rpc = self.gateway.rpc

        async def stale_live(method, **params):
            if method == "session.list" and "scope" not in params:
                return dict(sessions=[dict(id=tid, title="omher · saved")])
            return await rpc(method, **params)

        self.gateway.rpc = stale_live
        self.assertEqual(ok(await self.second.req("thread.list", bot="kami"))["threads"], [])
        self.assertFalse((await self.first.req("thread.open", bot="kami", thread=tid))["ok"])
        self.env.store.rows[tid]["archived"] = False
        restored = ok(await self.second.req("thread.list", bot="kami"))["threads"]
        self.assertEqual([row["thread"] for row in restored], [tid])
        ok(await self.first.req("thread.open", bot="kami", thread=tid))

    async def test_incomplete_listing_retains_an_omitted_attachment(self):
        tid = await self.seed_unattached()
        ok(await self.first.req("thread.open", bot="kami", thread=tid))
        rpc = self.gateway.rpc

        async def partial(method, **params):
            if method == "session.list":
                return dict(sessions=[], next_cursor="unread")
            return await rpc(method, **params)

        self.gateway.rpc = partial
        self.assertEqual(ok(await self.second.req("thread.list", bot="kami"))["threads"][0]["thread"], tid)
        ok(await self.first.req("chat.send", bot="kami", session=tid, text="still here"))

    async def test_a_partial_live_scan_does_not_confirm_archive(self):
        tid = await self.seed_unattached()
        ok(await self.first.req("thread.open", bot="kami", thread=tid))
        rpc = self.gateway.rpc

        async def partial(method, **params):
            if method == "session.list":
                return dict(sessions=[]) if "scope" in params else dict(sessions=[], next_cursor="more")
            return await rpc(method, **params)

        self.gateway.rpc = partial
        rows = ok(await self.second.req("thread.list", bot="kami"))["threads"]
        self.assertEqual([t["thread"] for t in rows], [tid])
        ok(await self.first.req("chat.send", bot="kami", session=tid, text="still here"))

    async def test_open_held_in_resume_cannot_reattach_after_removal(self):
        tid = await self.seed_unattached()
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            reply = await rpc(method, **params)
            if method == "session.resume":
                entered.set()
                await release.wait()
            return reply

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.first.req("thread.open", bot="kami", thread=tid))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            ok(await self.second.req("thread.remove", bot="kami", thread=tid))
        finally:
            release.set()
        self.assertFalse((await pending)["ok"])
        self.assertFalse((await self.second.req("chat.send", bot="kami", session=tid, text="old"))["ok"])
        self.assertFalse(self.gateway.find("prompt.submit"))

    async def test_a_list_captured_before_removal_cannot_republish_an_archived_id(self):
        tid = await self.seed_unattached()
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            result = await rpc(method, **params)
            if method == "session.list":
                entered.set()
                await release.wait()
            return result

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.first.req("thread.list", bot="kami"))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            ok(await self.second.req("thread.remove", bot="kami", thread=tid))
        finally:
            release.set()
        self.assertEqual(ok(await pending)["threads"], [])
        self.assertFalse((await self.second.req("thread.open", bot="kami", thread=tid))["ok"])

    async def test_archive_reaches_other_tabs_before_a_turn_end_can_drain_their_queues(self):
        for interrupt_ends_turn in (False, True):
            with self.subTest(interrupt_ends_turn=interrupt_ends_turn):
                tid = ok(await self.first.req("thread.create", bot="kami"))["thread"]
                self.gateway.push("message.start", {}, sid="rt-" + tid)
                await self.second.until(lambda es: any(e["event"] == "turn.start" and e.get("session") == tid for e in es))
                rpc = self.gateway.rpc
                conn = self.env.bridge.conns["kami"]

                async def interrupt(method, **params):
                    if interrupt_ends_turn and method == "session.interrupt":
                        await self.env.bridge._end_turn(conn, "interrupted", chat=conn.folders[tid])
                    return await rpc(method, **params)

                self.gateway.rpc = interrupt
                try:
                    ok(await self.first.req("thread.remove", bot="kami", thread=tid))
                    await self.second.until(lambda es: any(e["event"] == "thread.removed" and e.get("thread") == tid for e in es))
                    await self.second.until(lambda es: any(e["event"] == "turn.end" and e.get("session") == tid for e in es))
                finally:
                    self.gateway.rpc = rpc
                events = [e["event"] for e in self.second.events if e.get("session") == tid or e.get("thread") == tid]
                self.assertEqual([e for e in events if e in ("turn.end", "thread.removed")], ["thread.removed", "turn.end"])

    async def test_a_real_turn_end_during_an_unsuccessful_archive_is_delivered_once_after_release(self):
        tid = ok(await self.first.req("thread.create", bot="kami"))["thread"]
        self.gateway.push("message.start", {}, sid="rt-" + tid)
        await self.second.until(lambda es: any(e["event"] == "turn.start" and e.get("session") == tid for e in es))
        conn = self.env.bridge.conns["kami"]
        rpc = self.gateway.rpc
        observed = []
        emit = self.env.bridge.emit

        async def watch(event, bot, **fields):
            if event == "turn.end" and fields.get("session") == tid:
                observed.append((conn.folders[tid].closing, fields.get("outcome")))
            await emit(event, bot, **fields)

        async def interrupt(method, **params):
            if method == "session.interrupt":
                await self.env.bridge._end_turn(conn, "interrupted", chat=conn.folders[tid])
            if method == "session.mutate" and params["operation"] == "archive":
                raise GatewayRPCError("busy")
            return await rpc(method, **params)

        self.env.bridge.emit = watch
        self.gateway.rpc = interrupt
        self.assertFalse((await self.first.req("thread.remove", bot="kami", thread=tid))["ok"])
        self.assertEqual(observed, [(False, "interrupted")])
        self.assertFalse(any(e["event"] == "thread.removed" for e in self.second.events))
        ok(await self.second.req("chat.send", bot="kami", session=tid, text="next"))

    async def test_send_during_archive_is_refused_and_a_failed_archive_releases_the_target(self):
        tid = ok(await self.first.req("thread.create", bot="kami", title="first"))["thread"]
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "session.mutate" and params["operation"] == "archive":
                entered.set()
                await release.wait()
                raise GatewayRPCError("busy")
            return await rpc(method, **params)

        self.gateway.rpc = hold
        pending = asyncio.create_task(self.first.req("thread.remove", bot="kami", thread=tid))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            during = await self.second.req("chat.send", bot="kami", session=tid, text="during")
        finally:
            release.set()
        self.assertFalse((await pending)["ok"])
        self.assertFalse(during["ok"])
        self.assertEqual(during["error"]["code"], "busy")
        ok(await self.second.req("chat.send", bot="kami", session=tid, text="after"))
        self.assertEqual([p["text"] for p in self.gateway.find("prompt.submit")], ["after"])


class FolderIdentity(BridgeCase):
    async def asyncSetUp(self):
        self.env = env = await self.enterAsyncContext(Env())
        self.first, self.second = await self.open(env), await self.open(env)
        self.a, self.b = (str(env.home / name / "project") for name in ("left", "right"))
        for folder in (self.a, self.b):
            Path(folder).mkdir(parents=True)
        ok(await self.first.req("chat.open", bot="kami"))
        self.gateway = env.clients["kami"]

    async def test_same_leaf_in_different_projects_keeps_both_routes_and_both_proofs(self):
        sessions = {}

        def by_title(params):
            index = len(sessions)
            return sessions.setdefault(params["title"], dict(session_id=f"runtime-{index}",
                                        stored_session_id=f"stored-{index}", info=dict(cwd=params["cwd"])))

        self.gateway.answers["session.create"] = by_title
        a = ok(await self.first.req("folder.open", bot="kami", cwd=self.a))
        b = ok(await self.second.req("folder.open", bot="kami", cwd=self.b))
        for viewer, row in ((self.first, a), (self.second, b)):
            ok(await viewer.req("chat.send", bot="kami", session=row["session"], text="test"))
        self.assertEqual([x["session_id"] for x in self.gateway.find("prompt.submit")], ["runtime-0", "runtime-1"])
        self.assertEqual([a["cwd"], b["cwd"]], [self.a, self.b])
        self.assertTrue(a["recorded"] and b["recorded"])
        records = ob.read_folder_chats(self.env.bridge.omher_home)
        self.assertEqual([r["stored"] for r in records], ["stored-0", "stored-1"])
        self.assertEqual(list(sessions), [f'omher · project · {r["suffix"]}' for r in records])

    async def test_a_reused_gateway_id_cannot_overwrite_another_folders_record(self):
        first = ok(await self.first.req("folder.open", bot="kami", cwd=self.a))
        ok(await self.first.req("folder.close", bot="kami", session=first["session"]))
        self.gateway.answers["session.create"] = dict(session_id="other", stored_session_id=first["stored"],
                                                      info=dict(cwd=self.b))
        reply = await self.second.req("folder.open", bot="kami", cwd=self.b)
        self.assertFalse(reply["ok"])
        self.assertTrue(ob.is_folder_chat(self.env.bridge.omher_home, "kami", self.a, first["stored"]))
        self.assertFalse(ob.is_folder_chat(self.env.bridge.omher_home, "kami", self.b, first["stored"]))

    async def test_a_gateway_returning_the_wrong_directory_cannot_prove_an_open(self):
        self.gateway.answers["session.create"] = dict(session_id="foreign", info=dict(cwd=self.b))
        result = await self.first.req("folder.open", bot="kami", cwd=self.a)
        self.assertFalse(result["ok"])
        self.assertEqual(ob.read_folder_chats(self.env.bridge.omher_home), [])

    async def test_a_new_record_needs_its_original_title_and_cannot_fall_back_to_the_legacy_name(self):
        row = ok(await self.first.req("folder.open", bot="kami", cwd=self.a))
        title = self.gateway.find("session.create")[-1]["title"]
        self.assertRegex(title, r"^omher · project · [a-f0-9]{16}$")
        ok(await self.first.req("folder.close", bot="kami", session=row["session"]))
        self.gateway.answers["session.resume"] = dict(session_id="renewed", stored_session_id=row["stored"])
        for saved in ("omher · project", title + "x", title):
            before = len(self.gateway.find("session.resume"))
            with patch.object(ob, "read_session_title", return_value=(saved, self.a)):
                reply = await self.second.req("folder.resume", bot="kami", cwd=self.a, stored=row["stored"])
            self.assertEqual(reply["ok"], saved == title)
            self.assertEqual(len(self.gateway.find("session.resume")) - before, int(saved == title))


class ChatOwnership(BridgeCase):
    async def asyncSetUp(self):
        env = await self.enterAsyncContext(Env())
        self.first, self.second = await self.open(env), await self.open(env)
        self.main = ok(await self.first.req("chat.open", bot="kami"))
        self.gateway = env.clients["kami"]
        self.conn = env.bridge.conns["kami"]
        self.stored = self.conn.main_stored

    async def test_companion_cannot_open_an_alias_for_the_main_chat(self):
        self.gateway.sessions = [dict(id="alias", resolved_id=self.main["session_id"],
                                      title=ob.HER_TITLE, source="tui")]
        before = len(self.gateway.find("session.resume"))
        result = await self.first.req("her.open", bot="kami")
        self.assertFalse(result["ok"])
        self.assertEqual(len(self.gateway.find("session.resume")), before)
        self.assertFalse(self.conn.folders)

    async def test_a_reserved_title_on_a_foreign_session_cannot_trigger_create_by_title(self):
        self.gateway.sessions = [dict(id="foreign", title=ob.HER_TITLE, source="slack")]
        result = await self.first.req("her.open", bot="kami")
        self.assertFalse(result["ok"])
        self.assertFalse(self.gateway.find("session.create"))
        self.assertFalse(self.conn.folders)

    async def test_companion_create_does_not_retry_visibly_on_an_ambiguous_failure(self):
        self.gateway.answers["session.create"] = GatewayRPCError("request_failed")
        self.assertFalse((await self.first.req("her.open", bot="kami"))["ok"])
        self.assertEqual([p.get("hidden") for p in self.gateway.find("session.create")], [True])

    async def test_companion_cannot_attach_a_different_runtime_on_create_or_on_return(self):
        self.gateway.answers["session.create"] = dict(session_id=self.conn.main_id, stored_session_id="else")
        self.assertFalse((await self.first.req("her.open", bot="kami"))["ok"])
        self.assertFalse(self.conn.folders)
        self.gateway.answers["session.create"] = dict(session_id="rt-her", stored_session_id="her")
        sid = ok(await self.first.req("her.open", bot="kami"))["session"]
        self.gateway.answers["session.resume"] = dict(session_id=self.conn.main_id, stored_session_id="her")
        self.assertFalse((await self.second.req("her.open", bot="kami"))["ok"])
        self.assertEqual(self.conn.folders[sid].runtime_id, "rt-her")
        self.gateway.answers["session.resume"] = dict(session_id="next-her", stored_session_id="her")
        self.assertEqual(ok(await self.second.req("her.open", bot="kami"))["session"], sid)
        self.assertEqual(self.conn.folders[sid].runtime_id, "next-her")

    async def test_thread_creation_cannot_rename_the_main_runtime(self):
        self.gateway.answers["session.create"] = dict(session_id=self.conn.main_id, stored_session_id="other")
        before = len(self.gateway.find("session.mutate"))
        result = await self.first.req("thread.create", bot="kami", title="title")
        self.assertFalse(result["ok"])
        self.assertEqual(len(self.gateway.find("session.mutate")), before)
        self.assertFalse(self.conn.folders)

    async def test_a_legacy_refusal_after_reconnection_cannot_resubmit_create(self):
        entered, release = asyncio.Event(), asyncio.Event()
        client = self.gateway

        async def hold(method, **params):
            entered.set()
            await release.wait()
            raise GatewayRPCError("request_failed")

        client.rpc = hold
        pending = asyncio.create_task(self.first.req("thread.create", bot="kami", key="one"))
        try:
            await asyncio.wait_for(entered.wait(), 3)
            client.events.put_nowait(GatewayClientError("disconnected"))
            await self.second.until(lambda es: any(e.get("status") == "offline" for e in es), 3)
            with patch.object(ob, "OFFLINE_COOLDOWN", 0):
                ok(await self.second.req("chat.open", bot="kami"))
            replacement = self.conn.client
        finally:
            release.set()
        result = await pending
        self.assertFalse(replacement.find("session.create"))
        self.assertFalse(result["ok"])

    async def test_renewing_the_main_chat_cannot_take_over_an_attached_thread(self):
        self.gateway.answers["session.create"] = dict(session_id="rt-other", stored_session_id="thread")
        tid = ok(await self.first.req("thread.create", bot="kami"))["thread"]
        self.gateway.answers["session.resume"] = dict(session_id="rt-other", stored_session_id=self.main["session_id"])
        self.assertFalse((await self.second.req("chat.open", bot="kami"))["ok"])
        self.assertNotEqual(self.conn.main_id, self.conn.folders[tid].runtime_id)

    async def test_a_companion_resume_that_identifies_an_elsewhere_source_is_rejected(self):
        self.gateway.sessions = [dict(id="safe", title=ob.HER_TITLE, source="tui")]
        self.gateway.answers["session.resume"] = dict(session_id="foreign", stored_session_id="safe",
                                                       source="discord")
        self.assertFalse((await self.first.req("her.open", bot="kami"))["ok"])
        self.assertFalse(self.conn.folders)

    async def test_a_title_prefix_does_not_make_an_elsewhere_session_a_thread(self):
        for source in ("slack", "discord"):
            with self.subTest(source=source):
                self.gateway.sessions = [dict(id="external", title="omher · external", source=source)]
                self.assertEqual(ok(await self.first.req("thread.list", bot="kami"))["threads"], [])
                self.assertFalse((await self.second.req("thread.open", bot="kami", thread="external"))["ok"])
                self.assertFalse((await self.second.req("thread.remove", bot="kami", thread="external"))["ok"])

    async def test_a_live_row_with_missing_source_cannot_cover_up_a_stored_foreign_origin(self):
        self.gateway.answers["session.list"] = lambda p: {
            "sessions": [dict(id="external", title="omher · example", source="slack" if "scope" in p else None)]
        }
        self.assertEqual(ok(await self.first.req("thread.list", bot="kami"))["threads"], [])

    async def test_a_foreign_bot_chat_is_not_the_main_chat_even_when_the_title_matches(self):
        self.gateway.answers["session.list"] = dict(sessions=[dict(id="external", title="Bot Chat", source="discord")])
        before = len(self.gateway.find("session.resume"))
        self.assertFalse((await self.first.req("chat.open", bot="kami"))["ok"])
        self.assertEqual(len(self.gateway.find("session.resume")), before)
        self.assertEqual(self.conn.main_stored, self.stored)
        self.assertEqual(self.conn.main_id, self.main["session_id"])


class FirstListing(BridgeCase):
    async def test_bot_chat_resumes_with_gui_surface_only_for_the_verified_local_row(self):
        async with Env() as env:
            viewer = await self.open(env)
            await env.bridge._conn("kami")
            client = env.clients["kami"]
            row = dict(id="root", resolved_id="tip", title="Bot Chat", source="cli")
            client.answers["session.list"] = dict(sessions=[row])
            snap = dict(session_id="live", stored_session_id="tip", info={"source": "gui"}, messages=[])
            for change in ({"stored_session_id": "other"}, {"stored_session_id": None},
                           {"source": "telegram"}, {"info": {"source": "discord"}}):
                with self.subTest(change=change):
                    client.answers["session.resume"] = {**snap, **change}
                    self.assertFalse((await viewer.req("chat.open", bot="kami"))["ok"])
            client.answers["session.resume"] = dict(session_id="live", info={"source": "gui"})
            self.assertFalse((await viewer.req("chat.open", bot="kami"))["ok"])
            client.answers["session.resume"] = snap
            row.pop("source")
            self.assertFalse((await viewer.req("chat.open", bot="kami"))["ok"])
            row["source"] = "cli"
            self.assertEqual(ok(await viewer.req("chat.open", bot="kami"))["session_id"], "live")
            self.assertEqual(env.bridge.conns["kami"].main_stored, "tip")
            self.assertFalse(client.find("session.create"))
            self.assertFalse(client.find("prompt.submit"))

    async def test_thread_list_before_chat_open_excludes_the_saved_main_chat_without_creating_one(self):
        async with ThreadEnv() as env:
            viewer = await self.open(env)
            rows = ok(await viewer.req("thread.list", bot="kami"))["threads"]
            self.assertEqual(rows, [])
            self.assertEqual(env.clients["kami"].find("session.create"), [])
            ok(await viewer.req("chat.open", bot="kami"))

    async def test_closed_main_alias_must_never_be_admitted_through_the_live_list(self):
        async with Env() as env:
            viewer = await self.open(env)
            ok(await viewer.req("thread.list", bot="kami"))
            client = env.clients["kami"]

            def listing(p):
                if p.get("title") == ob.BOT_CHAT_TITLE:
                    return dict(sessions=[dict(id="old", title=ob.BOT_CHAT_TITLE, resolved_id="current")])
                return dict(sessions=[dict(id=sid, title="omher · same") for sid in ("old", "current")])

            client.answers["session.list"] = listing
            self.assertEqual(ok(await viewer.req("thread.list", bot="kami"))["threads"], [])
            for sid in ("old", "current"):
                self.assertFalse((await viewer.req("thread.remove", bot="kami", thread=sid))["ok"])
            self.assertEqual(client.find("session.mutate"), [])
