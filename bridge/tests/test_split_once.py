"""BOUNDARY rule 3. Subscribers to one Bot Chat must not repeat a bot's hand-off."""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))

import omher_bridge as ob  # noqa: E402
from test_bridge import BridgeCase, GatewayRPCError, HANG_GUARD_S, MAIN_RUNTIME, MAIN_STORED  # noqa: E402
from test_thread_split import A, B, block, finish_splits, open_line, split_jobs  # noqa: E402
from test_threads import HermesStore, ThreadEnv, ok  # noqa: E402


class SharedSplits(BridgeCase):
    async def asyncSetUp(self):
        self.store = HermesStore()
        self.home = None
        self.viewers = []
        self.jobs = {}
        self.first = await self.subscribe()

    async def subscribe(self, **kw):
        env = ThreadEnv(self.store, **kw)
        if self.home is None:
            self.home = env.bridge.omher_home
        else:
            env.bridge.omher_home = self.home
            env.bridge.home = self.home.parent
        await self.enterAsyncContext(env)
        socket = await self.open(env)
        ok(await socket.req("chat.open", bot="kami"))
        ok(await socket.req("thread.list", bot="kami"))
        client = env.clients["kami"]
        self.jobs[env.bridge] = split_jobs(env.bridge)
        self.viewers.append(client)
        return env.bridge, socket, client

    async def finish(self, viewer, text=None, **extra):
        bridge, socket, client = viewer
        ends = socket.kinds().count("turn.end")
        client.push("message.complete", {"text": text, "status": "complete", **extra})
        await finish_splits(socket, self.jobs[bridge], ends)

    def posts(self):
        return [post for client in self.viewers for post in client.find("prompt.submit")
                if post["session_id"] != MAIN_RUNTIME]

    def creates(self):
        return [call for client in self.viewers for call in client.find("session.create")]

    async def test_same_block_in_a_new_turn_is_new_work(self):
        for n in range(2):
            self.first[2].push("message.start", admission_id=f"run-{n}", execution_generation=4+n)
            await self.finish(self.first, block(A), admission_id=f"run-{n}")
        self.assertEqual(len(self.store.rows), 2)
        self.assertEqual(len({p["input_id"] for p in self.posts()}), 2)

    async def test_a_legacy_replay_can_regroup_anonymous_blocks(self):
        self.first[2].push("message.start")
        await self.finish(self.first, block(A) + "\n" + block(B))
        other = await self.subscribe()
        other[2].push("message.start")
        await self.finish(other, open_line(B))
        self.assertEqual(len(self.creates()), 2)
        self.assertEqual(len(self.posts()), 2)

    async def test_the_first_boundary_and_a_completion_only_admission_stay_linked(self):
        _, events, client = self.first
        client.push("message.start", {"turn_id": "stream"})
        client.push("message.delta", {"turn_id": "stream", "segment": 0, "offset": 0, "text": block(A)})
        client.push("message.delta", {"text": None})
        await events.until(lambda ev: any(e["event"] == "thread.split" for e in ev))
        await self.finish(self.first, block(A), admission_id="same")
        late = await self.subscribe()
        late[2].push("message.start", admission_id="same")
        await self.finish(late, block(A))
        self.assertIn("thread.added", late[1].kinds())
        self.assertEqual((len(self.creates()), len(self.posts())), (1, 1))

    async def test_a_late_anonymous_completion_is_not_proof_of_new_work(self):
        await self.finish(self.first, block(A), admission_id="run")
        late = await self.subscribe()
        await self.finish(late, block(A))
        self.assertIn("thread.split_failed", late[1].kinds())
        self.assertEqual((len(self.creates()), len(self.posts())), (1, 1))

    async def test_a_manual_send_can_repeat_the_same_words_after_a_split(self):
        _, socket, _ = self.first
        await self.finish(self.first, block(A), admission_id="run")
        [post] = self.posts()
        manual = ok(await socket.req("thread.create", bot="kami", title=A["title"], key="split-" + post["input_id"]))
        typed = ok(await socket.req("chat.send", bot="kami", session=manual["thread"], text=post["text"]))
        self.assertEqual((len(self.store.rows), len(self.posts())), (2, 2))
        self.assertNotEqual(post["input_id"], typed["input_id"])
        self.assertNotEqual(post["session_id"], self.posts()[-1]["session_id"])

    async def test_two_subscribers_and_a_restarted_viewer_send_once(self):
        other = await self.subscribe()
        for viewer in (self.first, other):
            viewer[2].push("message.start", {"turn_id": "stream"}, admission_id="same")
            viewer[2].push("message.delta", {"turn_id": "stream", "segment": 0, "offset": 0, "text": block(A)})
        await asyncio.gather(*(self.finish(v, persisted_turn={"final_assistant_row_id": 77})
                               for v in (self.first, other)))
        # A late subscriber only knows the saved row. Its block's spelling and position can differ.
        late = await self.subscribe()
        await self.finish(late, block(B) + "\n" + open_line(A), persisted_turn={"final_assistant_row_id": 77})
        self.assertEqual([p["text"] for p in self.posts()], [ob.split_task_text(x["task"]) for x in (A, B)])
        self.assertEqual((len(self.creates()), len(self.store.rows)), (2, 2))
        self.assertEqual(len({p["session_id"] for p in self.posts()}), 2)

    async def test_early_hand_off_and_a_late_viewer_share_the_turn_limit(self):
        _, events, first = self.first
        first.push("message.start", {"turn_id": "stream"}, admission_id="same")
        first.push("message.interim", {"turn_id": "stream", "segment": 0, "text": block(A) + "\n" + block(B)})
        await events.until(lambda ev: sum(e["event"] == "thread.split" for e in ev) == 2)
        self.assertNotIn("turn.end", events.kinds())
        late = await self.subscribe()
        extra, over = {"title": "C", "task": "third"}, {"title": "D", "task": "fourth"}
        await self.finish(late, "\n".join(map(block, (B, extra, over))), admission_id="same")
        self.assertEqual(len(self.creates()), 3)
        self.assertEqual([p["text"] for p in self.posts()], [ob.split_task_text(x["task"]) for x in (A, B, extra)])
        self.assertIn(("D", "limit"), [(e["title"], e["stage"]) for e in late[1].events
                                      if e["event"] == "thread.split_failed"])

    async def test_utf16_overlap_and_nonzero_start(self):
        _, _, client = self.first
        client.push("message.start", admission_id="a")
        text = "🍎\n" + block(A)
        stamp = {"turn_id": "stream", "segment": 0}
        client.push("message.delta", {**stamp, "text": text[:15], "offset": 0})
        client.push("message.delta", {**stamp, "text": text[10:], "offset": 11})
        await self.finish(self.first, admission_id="a")
        self.assertEqual(len(self.posts()), 1)
        # With a missing prefix even a top-level looking block may just be a fenced example.
        client.push("message.start", admission_id="b")
        client.push("message.delta", {"turn_id": "tail", "segment": 0, "text": block(B), "offset": 7})
        await self.finish(self.first, admission_id="b")
        self.assertEqual(len(self.posts()), 1)

    async def test_another_admission_cannot_quote_my_input(self):
        _, socket, client = self.first
        ok(await socket.req("chat.send", bot="kami", text="private words"))  # admission adm1
        client.push("message.start", admission_id="someone-else")
        await self.finish(self.first, block(A), admission_id="someone-else")
        self.assertEqual(self.posts()[0]["text"], ob.split_task_text(A["task"]))
        client.push("message.start", admission_id="adm1")
        await self.finish(self.first, block(B), admission_id="adm1")
        self.assertEqual(self.posts()[1]["text"], ob.split_task_text(B["task"], "private words"))

    async def test_the_next_anonymous_turn_cannot_inherit_a_missed_start(self):
        _, socket, client = self.first
        ok(await socket.req("chat.send", bot="kami", text="private words"))
        client.push("message.start", admission_id="someone-else")
        await self.finish(self.first, "done", admission_id="someone-else")
        client.push("message.start")
        await self.finish(self.first, block(A), persisted_turn={"final_assistant_row_id": 88})
        self.assertEqual(self.posts()[0]["text"], ob.split_task_text(A["task"]))
        client.push("message.start", admission_id="adm1")
        await self.finish(self.first, block(B), admission_id="adm1")
        self.assertEqual(self.posts()[1]["text"], ob.split_task_text(B["task"], "private words"))

    async def test_a_legacy_boundary_before_the_admission_is_known_quotes_nothing(self):
        _, socket, client = self.first
        ok(await socket.req("chat.send", bot="kami", text="private words"))
        client.push("message.start", {"turn_id": "stream"})
        client.push("message.interim", {"turn_id": "stream", "segment": 0, "text": block(A)})
        await socket.until(lambda ev: any(e["event"] == "thread.split" for e in ev))
        await self.finish(self.first, admission_id="someone-else")
        self.assertEqual(self.posts()[0]["text"], ob.split_task_text(A["task"]))
        [record] = ob.read_split_threads(self.home)
        self.assertNotIn("asked_input", record)
        self.assertNotIn("asked_row", record)

    async def test_a_cancelled_turn_and_a_superseded_stream_do_not_open_threads(self):
        _, socket, client = self.first
        client.push("message.start", admission_id="old", execution_generation=4)
        client.push("message.delta", {"text": block(A)}, admission_id="old", execution_generation=4)
        client.push("message.start", admission_id="next", execution_generation=5)
        client.push("message.delta", {"text": None}, admission_id="old", execution_generation=4)
        await self.finish(self.first, block(B), status="cancelled", admission_id="next")
        self.assertIn("turn.end", socket.kinds())
        self.assertFalse(self.posts())
        self.assertFalse(self.creates())

    async def test_a_late_viewer_gets_no_route_after_an_earlier_split(self):
        _, socket, client = self.first
        client.push("message.start", {"turn_id": "stream"}, admission_id="same")
        client.push("message.interim", {"turn_id": "stream", "segment": 0, "text": block(A)})
        await socket.until(lambda ev: any(e["event"] == "thread.split" for e in ev))
        tid = next(e["thread"] for e in socket.events if e["event"] == "thread.split")
        late = await self.subscribe()
        route = block({"thread": tid}, "omher-thread-route")
        await self.finish(late, route, admission_id="same")
        self.assertNotIn("thread.route", late[1].kinds())
        await self.finish(late, route, admission_id="different")
        self.assertIn("thread.route", late[1].kinds())
        self.assertEqual(len(self.posts()), 1)

    async def test_a_replay_cannot_reannounce_an_archived_thread(self):
        await self.finish(self.first, block(A), admission_id="same")
        [thread] = self.store.rows.values()
        thread["archived"] = True
        other = await self.subscribe()
        await self.finish(other, block(A), admission_id="same")
        self.assertNotIn("thread.added", other[1].kinds())
        self.assertNotIn("thread.split", other[1].kinds())
        self.assertEqual(len(self.creates()), 1)
        self.assertEqual(len(self.posts()), 1)

    async def test_legacy_desktop_create_and_streaming_receipt(self):
        other = await self.subscribe(legacy=True)
        _, socket, client = other
        client.model_info["desktop_contract"] = {}
        ok(await socket.req("chat.open", bot="kami"))
        real = client.rpc

        async def legacy(method, **params):
            result = await real(method, **params)
            return {"status": "streaming"} if method == "prompt.submit" else result

        client.rpc = legacy
        client.push("message.start", {"turn_id": "legacy"})
        await self.finish(other, block(A))
        [made] = self.creates()
        self.assertIn("idempotency_key", made)
        self.assertIn("thread.split", socket.kinds())
        self.assertEqual(len(self.posts()), 1)

    async def test_lost_submit_reply_never_announces_success_or_retries(self):
        _, socket, client = self.first
        real = client.rpc

        async def lose(method, **params):
            result = await real(method, **params)
            if method == "prompt.submit":
                raise TimeoutError("lost reply")
            return result

        client.rpc = lose
        client.push("message.start", admission_id="same")
        await self.finish(self.first, block(A), admission_id="same")
        self.assertNotIn("thread.split", socket.kinds())
        self.assertIn("thread.split_failed", socket.kinds())
        replay = await self.subscribe()
        await self.finish(replay, block(A), admission_id="same")
        self.assertIn("thread.split_failed", replay[1].kinds())
        self.assertEqual((len(self.creates()), len(self.posts())), (1, 1))

    async def test_an_old_turn_cannot_send_after_a_parent_change(self):
        bridge, socket, client = self.first
        real = client.rpc

        async def replace(method, **params):
            result = await real(method, **params)
            if method == "session.create":
                bridge.conns["kami"].main_stored = "different-main"
            return result

        client.rpc = replace
        client.push("message.start", admission_id="a")
        await self.finish(self.first, block(A) + "\n" + block(B), admission_id="a")
        self.assertEqual(len(self.creates()), 1)
        self.assertEqual(self.posts(), [])
        self.assertIn("thread.split_failed", socket.kinds())
        self.assertFalse(ob.read_split_threads(self.home))

    async def test_a_create_error_after_commit_is_not_a_legacy_probe(self):
        _, socket, client = self.first
        real = client.rpc

        async def unconfirmed(method, **params):
            result = await real(method, **params)
            if method == "session.create":
                raise GatewayRPCError("request_failed")
            return result

        client.rpc = unconfirmed
        await self.finish(self.first, block(A), admission_id="same")
        await self.finish(await self.subscribe(), block(A), admission_id="same")
        self.assertIn("thread.split_failed", socket.kinds())
        self.assertEqual((len(self.creates()), len(self.store.rows), len(self.posts())), (1, 1, 0))

    async def test_a_request_id_conflict_never_changes_the_idempotency_contract(self):
        _, socket, client = self.first
        real = client.rpc

        async def conflict(method, **params):
            if method == "session.create" and "request_id" in params:
                raise GatewayRPCError("invalid_params", {"field": "request_id"})
            return await real(method, **params)

        client.rpc = conflict
        await self.finish(self.first, block(A), admission_id="a")
        self.assertIn("thread.split_failed", socket.kinds())
        self.assertFalse(self.creates())
        self.assertFalse(self.posts())

    async def test_no_rename_or_submit_to_a_recorded_folder_returned_as_new(self):
        _, socket, client = self.first
        ob.record_folder_chat(self.home, "kami", str(self.home.parent), "saved-folder")
        real = client.rpc

        async def reuse(method, **params):
            if method == "session.create":
                return {"session_id": "old-runtime", "stored_session_id": "saved-folder"}
            return await real(method, **params)

        client.rpc = reuse
        await self.finish(self.first, block(A), admission_id="a")
        self.assertFalse(client.find("session.mutate"))
        self.assertFalse(self.posts())
        self.assertIn("thread.split_failed", socket.kinds())

    async def test_unconfirmed_or_mismatched_receipts_do_not_create_task_cards(self):
        _, socket, client = self.first
        real = client.rpc
        receipts = iter([{}, {"status": "queued", "admission_id": "wrong", "ref": {"session_id": MAIN_STORED}},
                         {"status": "terminal", "outcome": "cancelled"}, {"status": "started"}])

        async def mismatch(method, **params):
            result = await real(method, **params)
            return next(receipts) if method == "prompt.submit" else result

        client.rpc = mismatch
        for n in range(4):
            await self.finish(self.first, block(A), admission_id=f"run-{n}")
        self.assertEqual(len(self.posts()), 4)
        self.assertFalse(ob.read_split_threads(self.home))
        self.assertNotIn("thread.split", socket.kinds())
        self.assertEqual(socket.kinds().count("thread.split_failed"), 4)

    async def test_a_link_or_an_unwritable_claim_prevents_the_first_rpc(self):
        _, socket, _ = self.first
        self.home.mkdir(exist_ok=True)
        destination = self.home.parent / "other"
        destination.mkdir()
        claims = self.home / "split-claims"
        claims.symlink_to(destination, target_is_directory=True)
        await self.finish(self.first, block(A), admission_id="one")
        self.assertEqual(list(destination.iterdir()), [])
        claims.unlink()
        with mock.patch.object(ob.os, "replace", side_effect=OSError("disk full")):
            await self.finish(self.first, block(A), admission_id="two")
        self.assertEqual(self.creates(), [])
        self.assertEqual(socket.kinds().count("thread.split_failed"), 2)

    async def test_a_damaged_claim_is_never_reinitialized(self):
        await self.finish(self.first, block(A), admission_id="same")
        [marker] = list((self.home / "split-claims").glob("*.json"))
        data = marker.read_bytes()
        self.assertNotIn(A["task"].encode(), data)
        self.assertNotIn(A["title"].encode(), data)
        self.assertNotIn(b"same", data)
        self.assertNotIn(MAIN_STORED.encode(), data)
        marker.write_bytes(b"{")
        other = await self.subscribe()
        await self.finish(other, block(A), admission_id="same")
        self.assertEqual(marker.read_bytes(), b"{")
        self.assertIn("thread.split_failed", other[1].kinds())
        self.assertEqual((len(self.creates()), len(self.posts())), (1, 1))

    async def test_a_missing_card_is_not_permission_to_repeat_a_confirmed_task(self):
        with mock.patch.object(ob, "record_split_thread", side_effect=OSError("disk full")):
            with self.assertLogs(ob.log, level="ERROR"):
                await self.finish(self.first, block(A), admission_id="same")
        self.assertFalse(ob.read_split_threads(self.home))
        self.assertIn("thread.split", self.first[1].kinds())
        other = await self.subscribe()
        await self.finish(other, block(A), admission_id="same")
        self.assertIn("thread.split_failed", other[1].kinds())
        self.assertEqual((len(self.creates()), len(self.posts())), (1, 1))

    async def test_bridge_shutdown_during_submit_never_unlocks_an_automatic_retry(self):
        bridge, _, client = self.first
        real = client.rpc
        committed = asyncio.Event()

        async def no_reply(method, **params):
            result = await real(method, **params)
            if method == "prompt.submit":
                committed.set()
                await asyncio.Future()
            return result

        client.rpc = no_reply
        client.push("message.start", {"turn_id": "stream"}, admission_id="a")
        client.push("message.delta", {"turn_id": "stream", "segment": 0, "offset": 0, "text": block(A)})
        client.push("message.delta", {"text": None})
        await asyncio.wait_for(committed.wait(), HANG_GUARD_S)
        await bridge.close()
        other = await self.subscribe()
        await self.finish(other, open_line(A), admission_id="a")
        self.assertIn("thread.split_failed", other[1].kinds())
        self.assertEqual((len(self.creates()), len(self.posts())), (1, 1))

    async def test_manual_create_never_reissues_an_ambiguous_request_in_another_dialect(self):
        for reason in ("request_failed", "invalid_params"):
            with self.subTest(reason=reason):
                _, socket, client = await self.subscribe()
                real = client.rpc

                async def ambiguous(method, **params):
                    response = await real(method, **params)
                    if method == "session.create" and params.get("request_id"):
                        raise GatewayRPCError(reason)
                    return response

                client.rpc = ambiguous
                result = await socket.req("thread.create", bot="kami", title="check", key=reason)
                self.assertFalse(result["ok"])
                self.assertEqual(len(client.find("session.create")), 1)
                # A user-initiated retry retains the same key and recovers the first thread.
                client.rpc = real
                recovered = ok(await socket.req("thread.create", bot="kami", title="check", key=reason))
                self.assertEqual(recovered["thread"], self.store.keys["omher-thread:kami:" + reason])

    async def test_missing_or_contradictory_commit_receipt_never_announces_a_handoff(self):
        _, socket, client = self.first
        real = client.rpc
        responses = iter([{"status": "streaming", "outcome": "cancelled"},
                          {"status": "started", "admission_id": "unrelated", "input_id": "other"},
                          {"status": "queued", "admission_id": "   "},
                          {"status": "streaming", "session_id": MAIN_STORED}])

        async def mismatch(method, **params):
            result = await real(method, **params)
            return next(responses) if method == "prompt.submit" else result

        client.rpc = mismatch
        for n in range(4):
            await self.finish(self.first, block(A), admission_id=f"unrelated-{n}")
        self.assertEqual(len(self.posts()), 4)
        self.assertNotIn("thread.split", socket.kinds())
        self.assertEqual(socket.kinds().count("thread.split_failed"), 4)
