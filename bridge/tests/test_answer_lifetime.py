"""Only the visible occurrence in a live, bridge-owned chat can be answered or receive a held send (rule 3)."""
from __future__ import annotations

import asyncio
import sys
import threading
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_bridge as harness  # noqa: E402
from test_bridge import BridgeCase, Env, MAIN_RUNTIME, MAIN_STORED  # noqa: E402


class TwoViewers(BridgeCase):
    async def asyncSetUp(self):
        self.env = env = await self.enterAsyncContext(Env())
        self.a, self.b = await self.open(env), await self.open(env)
        self.opened = (await self.a.req("chat.open", bot="kami"))["result"]
        self.gateway = env.clients["kami"]
        self.conn = env.bridge.conns["kami"]
        self.body = dict(prompt_id="p", kind="approval", command="echo A", execution_generation=3,
                         choices=["once", "deny"], timeout_s=30)

    def shown(self):
        return [e for e in self.a.events if e["event"] == "approval.request"]

    async def show(self, **kw):
        n = len(self.shown())
        self.gateway.push("approval.request", {**self.body, **kw})
        await self.a.until(lambda _: len(self.shown()) > n)
        return self.shown()[-1]["request_id"]

    async def answer(self, rid, *, viewer=None, choice="once"):
        return await (viewer or self.a).req("approval.respond", bot="kami", request_id=rid, choice=choice)

    async def test_full_history_keeps_closed_occurrences_and_notifies_viewers_without_losing_chat(self):
        for i in range(4096):
            turn = harness.ob._PromptTurn(3)
            turn.close("settled")
            self.conn.prompt_turns[str(i)] = turn
        first = self.conn.prompt_turns["0"]
        self.gateway.push("approval.request", self.body)
        await self.a.until(lambda es: any(e["event"] == "prompt.limit" for e in es), 2)
        snap = await self.gateway.rpc("session.resume", session_id=MAIN_STORED)
        self.gateway.answers["session.resume"] = {**snap, "prompts": [self.body]}
        self.assertTrue((await self.b.req("chat.open", bot="kami"))["ok"])
        await self.b.until(lambda es: sum(e["event"] == "prompt.limit" for e in es) == 2, 2)
        self.assertEqual(self.shown(), [])
        self.assertEqual(len(self.conn.prompt_turns), 4096)
        self.assertIs(first, self.conn.prompt_turns["0"])
        self.assertFalse(first.register("settled", 1.0))
        self.assertEqual(self.gateway.find("approval.respond"), [])

    async def test_capacity_still_allows_the_current_chat_to_settle_exactly_once(self):
        for i in range(4095):
            self.conn.prompt_turns[str(i)] = harness.ob._PromptTurn(3)
        rid = await self.show()
        self.assertEqual(len(self.conn.prompt_turns), 4096)
        self.assertTrue((await self.answer(rid))["ok"])
        self.assertFalse((await self.answer(rid, viewer=self.b))["ok"])
        self.assertEqual(len(self.gateway.find("approval.respond")), 1)

    async def test_old_answer_cannot_authorize_a_reused_gateway_id(self):
        first = await self.show()
        again = await self.show()
        self.assertEqual(first, again)
        second = await self.show(command="echo B", execution_generation=4)
        self.assertNotEqual(first, second)
        self.assertFalse((await self.answer(first))["ok"])
        self.assertFalse((await self.answer(second, choice="always"))["ok"])
        self.assertFalse((await self.a.req("clarify.respond", bot="kami", request_id=second, answer="yes"))["ok"])
        self.gateway.push("approval.settled", dict(prompt_id="p", execution_generation=3))
        self.gateway.push("message.start", execution_generation=4)
        await self.a.until(lambda ev: any(e["event"] == "turn.start" for e in ev))
        self.assertTrue((await self.answer(second))["ok"])
        self.assertEqual(self.gateway.find("approval.respond"), [
            dict(session_id=MAIN_RUNTIME, prompt_id="p", execution_generation=4, choice="once")])
        self.assertEqual(self.gateway.find("clarify.respond"), [])

    async def test_identical_replays_do_not_restart_the_deadline(self):
        now = [50.0]
        self.env.bridge.clock = lambda: now[0]
        rid = await self.show()
        now[0] += 18
        self.assertEqual(await self.show(), rid)
        self.assertEqual(self.shown()[-1]["timeout_s"], 12)
        now[0] += 12
        self.assertFalse((await self.answer(rid))["ok"])
        self.assertEqual(self.gateway.find("approval.respond"), [])

    async def test_second_click_is_refused_before_the_first_gateway_ack(self):
        rid = await self.show()
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "approval.respond" and not entered.is_set():
                entered.set()
                await release.wait()
            return await rpc(method, **params)

        self.gateway.rpc = hold
        first = asyncio.create_task(self.answer(rid))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            other = await self.answer(rid, viewer=self.b)
        finally:
            release.set()
            result = await first
        self.assertFalse(other["ok"])
        self.assertTrue(result["ok"])
        self.assertEqual(len(self.gateway.find("approval.respond")), 1)

    async def test_lost_ack_leaves_a_closed_occurrence_even_when_a_snapshot_repeats_it(self):
        rid = await self.show()
        self.gateway.answers["approval.respond"] = TimeoutError()
        first = await self.answer(rid)
        self.assertFalse(first["ok"])
        snap = await self.gateway.rpc("session.resume", session_id=MAIN_STORED)
        self.gateway.answers["session.resume"] = {**snap, "prompts": [self.body]}
        await self.b.req("chat.open", bot="kami")
        await self.a.req("hello")
        self.assertEqual(len(self.shown()), 1)
        self.assertFalse((await self.answer(rid))["ok"])
        self.assertEqual(len(self.gateway.find("approval.respond")), 1)

    async def test_settlement_during_open_cannot_recreate_a_card(self):
        rid = await self.show()
        snap = await self.gateway.rpc("session.resume", session_id=MAIN_STORED)
        self.gateway.answers["session.resume"] = {**snap, "prompts": [self.body]}
        started, finish = threading.Event(), threading.Event()

        def held(*args):
            started.set()
            self.assertTrue(finish.wait(4))
            return {}

        with patch.object(self.env.bridge, "_senders", side_effect=held):
            late = asyncio.create_task(self.a.req("chat.open", bot="kami"))
            try:
                self.assertTrue(await asyncio.to_thread(started.wait, 2))
                self.gateway.push("approval.settled", dict(prompt_id="p", execution_generation=3))
                await self.a.until(lambda ev: any(e["event"] == "prompt.expired" for e in ev))
            finally:
                finish.set()
            self.assertTrue((await late)["ok"])
        await self.a.req("hello")
        self.assertEqual(len(self.shown()), 1)
        self.assertFalse((await self.answer(rid))["ok"])
        self.assertEqual(self.gateway.find("approval.respond"), [])

    async def test_an_interview_requires_an_explicit_answer_or_skip_for_every_remaining_question(self):
        for i, supplied in enumerate(({"answers": {}}, {"answers": {"q1": "A"}}, {"answer": "one"},
                                      {"answer": "one", "answers": {"q1": "A", "q2": None, "q3": None}})):
            with self.subTest(supplied=supplied):
                self.gateway.events.put_nowait({"id": f"missing-{i}", "method": "clarify",
                    "params": {"session_id": MAIN_RUNTIME, "questions": harness.NeedsYou.QUESTIONS}})
                await self.synced()
                rid = [e["request_id"] for e in self.a.events if e["event"] == "clarify.request"][-1]
                before = len(self.gateway.find("clarify.lock"))
                result = await self.a.req("clarify.respond", bot="kami", request_id=rid, **supplied)
                self.assertEqual(len(self.gateway.find("clarify.lock")), before)
                self.assertEqual(result["error"]["code"], "bad_request")
                self.gateway.answers["clarify.lock"] = lambda p: {
                    "status": "ok", "remaining": ["q1", "q2", "q3"][int(p["question_id"][1:]):]}
                good = await self.b.req("clarify.respond", bot="kami", request_id=rid,
                                        answers={"q1": "A", "q2": None, "q3": None})
                self.assertTrue(good["ok"])
                self.assertEqual([x["answer"] for x in self.gateway.find("clarify.lock")[before:]], ["A", None, None])

    async def test_live_offer_while_reading_does_not_hide_unrelated_updates_from_the_snapshot(self):
        old = await self.show()
        snapshot = await self.gateway.rpc("session.resume", session_id=MAIN_STORED)
        rpc = self.gateway.rpc

        async def late(method, **params):
            if method == "session.resume":
                self.gateway.push("approval.request", {**self.body, "prompt_id": "live", "command": "live"})
                await self.synced()
                return {**snapshot, "prompts": [
                    {**self.body, "prompt_id": "other", "command": "retained"},
                    {**self.body, "prompt_id": "live", "command": "out of date"},
                ], "running": True}
            return await rpc(method, **params)

        self.gateway.rpc = late
        self.assertTrue((await self.b.req("chat.open", bot="kami"))["ok"])
        await self.b.req("hello")
        await self.synced()
        self.assertFalse((await self.answer(old))["ok"])
        self.assertIn("retained", [e["command"] for e in self.shown()])
        self.assertNotIn("out of date", [e["command"] for e in self.shown()])
        live = next(e for e in self.shown() if e["command"] == "live")
        self.assertTrue((await self.answer(live["request_id"]))["ok"])
        self.assertEqual([p["prompt_id"] for p in self.gateway.find("approval.respond")], ["live"])

    async def test_cancel_during_an_interview_prevents_the_remaining_answers(self):
        self.gateway.events.put_nowait({"id": "q", "method": "clarify",
                                       "params": {"session_id": MAIN_RUNTIME, "questions": harness.NeedsYou.QUESTIONS}})
        await self.a.until(lambda ev: any(e["event"] == "clarify.request" for e in ev))
        rid = next(e["request_id"] for e in self.a.events if e["event"] == "clarify.request")
        rpc = self.gateway.rpc

        async def reply(method, **params):
            if method == "clarify.lock" and params["question_id"] == "q1":
                self.gateway.push("request.cancel", {"id": "q", "reason": "timeout"})
                await self.b.until(lambda ev: any(e["event"] == "prompt.expired" for e in ev))
            return await rpc(method, **params)

        self.gateway.rpc = reply
        answer = await self.a.req("clarify.respond", bot="kami", request_id=rid, answers={"q1": "A", "q2": "B", "q3": None})
        self.assertFalse(answer["ok"])
        self.assertEqual([p["question_id"] for p in self.gateway.find("clarify.lock")], ["q1"])

    async def test_unconfirmed_gateway_receipts_cannot_clear_a_guarded_message(self):
        for result in ({}, {"status": "terminal", "outcome": "cancelled", "admission_id": "id"},
                       {"status": "started", "admission_id": "id", "input_id": "other"},
                       {"status": "queued", "admission_id": "id", "session_id": "other"},
                       {"status": "started", "admission_id": "id", "ref": {"session_id": "other"}}):
            with self.subTest(keys=tuple(result)):
                self.gateway.answers["prompt.submit"] = result
                answer = await self.a.req("chat.send", bot="kami", text="later", queued=True,
                                          expected_session_id=MAIN_RUNTIME)
                self.assertFalse(answer["ok"])
                self.assertEqual(answer["error"]["code"], "uncertain")
        self.assertEqual(len(self.gateway.find("prompt.submit")), 5)

    async def test_steer_cannot_be_submitted_to_a_replacement_conversation(self):
        answer = await self.a.req("chat.steer", bot="kami", text="follow up", expected_session_id="other")
        self.assertFalse(answer["ok"])
        self.assertEqual(self.gateway.find("session.steer"), [])

    async def test_outbox_requires_the_opened_main_and_the_same_gateway_after_async_preparation(self):
        for foreign in ("foreign", "", None, 123):
            answer = await self.a.req("chat.send", bot="kami", queued=True, text="later", expected_session_id=foreign)
            self.assertFalse(answer["ok"])
        self.assertTrue(self.opened.get("guarded_send"))

        async def switch(_):
            self.conn.main_id = "new-runtime"

        with patch.object(self.env.bridge, "_probe_clarify_batch", side_effect=switch):
            answer = await self.a.req("chat.send", bot="kami", text="later", queued=True,
                                      expected_session_id=MAIN_RUNTIME)
            self.assertFalse(answer["ok"])
        self.assertEqual(self.gateway.find("prompt.submit"), [])
        self.conn.main_id = MAIN_RUNTIME
        result = await self.a.req("chat.send", bot="kami", text="later", queued=True, expected_session_id=MAIN_RUNTIME)
        self.assertTrue(result["result"]["input_id"])
        self.assertEqual([p["session_id"] for p in self.gateway.find("prompt.submit")], [MAIN_RUNTIME])

    async def test_an_expired_or_malformed_success_envelope_never_confirms_our_answer(self):
        for gen, response, code in (
                (4, {"status": "already_resolved", "prompt_id": "p"}, "stale_prompt"),
                (5, {"status": "resolved", "prompt_id": "other"}, "uncertain"),
                (6, {}, "uncertain"), (7, None, "uncertain")):
            with self.subTest(generation=gen):
                rid = await self.show(execution_generation=gen)
                self.gateway.answers["approval.respond"] = response
                answer = await self.answer(rid)
                self.assertFalse(answer["ok"])
                self.assertEqual(answer["error"]["code"], code)
                self.assertFalse((await self.answer(rid))["ok"])
        self.assertEqual(len(self.gateway.find("approval.respond")), 4)

    async def test_early_interview_expiry_or_competing_answers_stop_the_loop(self):
        for i, response in enumerate(({"status": "expired"}, {"status": "ok", "remaining": ["q3"]}, None)):
            with self.subTest(response=response):
                self.gateway.events.put_nowait({"id": f"q{i}", "method": "clarify",
                                               "params": {"session_id": MAIN_RUNTIME, "questions": harness.NeedsYou.QUESTIONS}})
                await self.a.until(lambda ev: sum(e["event"] == "clarify.request" for e in ev) > i)
                rid = [e["request_id"] for e in self.a.events if e["event"] == "clarify.request"][-1]
                self.gateway.answers["clarify.lock"] = response
                answer = await self.a.req("clarify.respond", bot="kami", request_id=rid, answers={"q1": "A", "q2": "B", "q3": None})
                self.assertFalse(answer["ok"])
                self.assertEqual(answer["error"]["code"], "stale_prompt" if i == 0 else "uncertain")
        self.assertEqual([p["question_id"] for p in self.gateway.find("clarify.lock")], ["q1", "q1", "q1"])

    async def synced(self, viewer=None):
        viewer = viewer or self.a
        count = viewer.kinds().count("status")
        self.gateway.push("status.update", {"text": "synced"}, sid=self.conn.main_id)
        await viewer.until(lambda ev: viewer.kinds().count("status") > count)

    async def reopen(self, prompts, **overrides):
        snap = await self.gateway.rpc("session.resume", session_id=MAIN_STORED)
        self.gateway.answers["session.resume"] = {**snap, "running": True, "prompts": prompts, **overrides}
        self.assertTrue((await self.b.req("chat.open", bot="kami"))["ok"])
        await self.b.req("hello")
        await self.synced()

    async def test_no_actions_are_created_for_an_explicitly_empty_first_offer(self):
        self.gateway.push("approval.request", {**self.body, "choices": []})
        await self.synced()
        self.assertEqual(self.shown(), [])
        self.assertFalse((await self.answer(self.body["prompt_id"]))["ok"])
        self.assertEqual(self.gateway.find("approval.respond"), [])

    async def test_a_late_end_without_a_start_cannot_hide_a_newer_offer_from_a_reconnecting_viewer(self):
        current = {**self.body, "execution_generation": 4}
        rid = await self.show(execution_generation=4)
        self.gateway.push("message.complete", {"text": "previous"}, execution_generation=3)
        await self.synced()
        self.assertNotIn("turn.end", self.a.kinds())
        await self.reopen([current], execution_generation=4)
        self.assertIn(rid, [e["request_id"] for e in self.b.events if e["event"] == "approval.request"])
        self.assertTrue((await self.answer(rid))["ok"])
        self.assertEqual([p["execution_generation"] for p in self.gateway.find("approval.respond")], [4])

    async def test_description_change_does_not_create_a_second_action_during_gateway_write(self):
        rid = await self.show()
        entered, release = asyncio.Event(), asyncio.Event()
        rpc = self.gateway.rpc

        async def hold(method, **params):
            if method == "approval.respond" and not entered.is_set():
                entered.set()
                await release.wait()
            return await rpc(method, **params)

        self.gateway.rpc = hold
        first = asyncio.create_task(self.answer(rid))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            self.gateway.push("approval.request", {**self.body, "description": "Approval needed"})
            await self.synced()
            self.assertEqual([e["request_id"] for e in self.shown()], [rid])
            self.assertFalse((await self.answer(rid, viewer=self.b, choice="deny"))["ok"])
        finally:
            release.set()
            result = await first
        self.assertTrue(result["ok"])
        self.assertEqual([p["choice"] for p in self.gateway.find("approval.respond")], ["once"])

    async def test_resumed_offer_replaces_previous_choices_even_in_the_same_turn(self):
        old = await self.show()
        await self.reopen([{**self.body, "choices": ["deny"], "command": "echo B"}])
        self.assertFalse((await self.answer(old))["ok"])
        self.assertEqual(self.shown()[-1]["command"], "echo B")
        new = self.shown()[-1]["request_id"]
        self.assertFalse((await self.answer(new))["ok"])
        self.assertTrue((await self.answer(new, choice="deny"))["ok"])
        self.assertEqual([p["choice"] for p in self.gateway.find("approval.respond")], ["deny"])

    async def test_empty_snapshot_retires_both_kinds_of_pending_requests(self):
        old = await self.show()
        self.gateway.events.put_nowait({"id": "q", "method": "clarify",
                                       "params": {"session_id": MAIN_RUNTIME, "questions": harness.NeedsYou.QUESTIONS}})
        await self.synced()
        q = next(e["request_id"] for e in self.a.events if e["event"] == "clarify.request")
        await self.reopen([], running=False, open_requests=[])
        self.assertFalse((await self.answer(old))["ok"])
        self.assertFalse((await self.a.req("clarify.respond", bot="kami", request_id=q, answer="A"))["ok"])
        self.assertEqual(self.gateway.find("approval.respond") + self.gateway.find("clarify.lock"), [])
        self.assertEqual({e["request_id"] for e in self.a.events if e["event"] == "prompt.expired"}, {q, old})

    async def test_disallowed_replacement_does_not_leave_the_old_allow_action(self):
        for i, choices in enumerate(([], ["other"], "once", None)):
            with self.subTest(choices=choices):
                rid = await self.show(prompt_id=f"p{i}")
                n = len(self.shown())
                self.gateway.push("approval.request", {**self.body, "prompt_id": f"p{i}", "choices": choices})
                await self.synced()
                self.assertEqual(len(self.shown()), n)
                self.assertFalse((await self.answer(rid))["ok"])
        self.assertEqual(self.gateway.find("approval.respond"), [])

    async def test_generation_changes_revoke_old_actions_and_ignore_delayed_turn_end(self):
        old = await self.show()
        self.gateway.events.put_nowait({"id": "q", "method": "clarify",
                                       "params": {"session_id": MAIN_RUNTIME, "questions": harness.NeedsYou.QUESTIONS}})
        self.gateway.push("message.start", execution_generation=4)
        await self.synced()
        q = next(e["request_id"] for e in self.a.events if e["event"] == "clarify.request")
        self.assertFalse((await self.a.req("clarify.respond", bot="kami", request_id=q, answer="A"))["ok"])
        self.assertFalse((await self.answer(old))["ok"])
        current = await self.show(execution_generation=4)
        self.gateway.push("message.complete", {"text": "late"}, execution_generation=3)
        await self.synced()
        self.assertNotIn("turn.end", self.a.kinds())
        self.assertTrue((await self.answer(current))["ok"])
        self.assertEqual(self.gateway.find("clarify.lock"), [])
        self.assertEqual([p["execution_generation"] for p in self.gateway.find("approval.respond")], [4])

    async def test_unanswered_prompt_returns_with_fresh_id_after_gateway_drop(self):
        rid = await self.show()
        with patch.object(harness.ob, "RECOVER_POLL", (0.01, 0.02)):
            self.env.ready = {"kami"}
            self.gateway.events.put_nowait(harness.GatewayClientError("gateway disconnected"))
            await self.a.until(lambda ev: "bot.restarted" in self.a.kinds())
        self.gateway = self.env.clients["kami"]
        await self.reopen([self.body])
        self.assertEqual(len(self.shown()), 2)
        self.assertFalse((await self.answer(rid))["ok"])
        self.assertTrue((await self.answer(self.shown()[-1]["request_id"]))["ok"])

    async def test_a_new_runtime_can_own_the_same_id_and_generation(self):
        self.assertTrue((await self.answer(await self.show()))["ok"])
        await self.reopen([self.body], session_id="runtime-two")
        self.assertTrue((await self.answer(self.shown()[-1]["request_id"]))["ok"])
        self.assertEqual([p["session_id"] for p in self.gateway.find("approval.respond")], [MAIN_RUNTIME, "runtime-two"])

    async def test_a_duplicate_interview_key_across_chats_cannot_address_either(self):
        folder = (await self.a.req("folder.open", bot="kami", cwd=str(self.env.home)))["result"]["session"]
        for sid in (MAIN_RUNTIME, "rt-folder-0"):
            self.gateway.events.put_nowait({"id": "q", "method": "clarify",
                                           "params": {"session_id": sid, "questions": harness.NeedsYou.QUESTIONS}})
        await self.synced()
        seen = [e for e in self.a.events if e["event"] == "clarify.request"]
        self.assertTrue(seen)
        for event in seen:
            scope = {"session": folder} if event.get("session") else {}
            self.assertFalse((await self.a.req("clarify.respond", bot="kami", request_id=event["request_id"],
                                               answer="A", **scope))["ok"])
        self.assertEqual(self.gateway.find("clarify.lock"), [])

    async def test_changed_offer_and_settlement_cannot_outrun_the_receipt(self):
        rpc = self.gateway.rpc
        async def hold(method, **params):
            result = await rpc(method, **params)
            if method == "approval.respond":
                pid = params["prompt_id"]
                self.gateway.push("approval.request", {**self.body, "prompt_id": pid, "description": "changed"})
                self.gateway.push("approval.settled", {"prompt_id": pid, "execution_generation": 3})
                await self.synced(self.b)
                if pid == "lost":
                    raise TimeoutError()
            return result
        self.gateway.rpc = hold
        for pid in ("ok", "lost"):
            with self.subTest(pid=pid):
                rid = await self.show(prompt_id=pid)
                n = len(self.shown())
                self.assertEqual((await self.answer(rid))["ok"], pid == "ok")
                await self.synced(self.b)
                observed = [(e["reason"], e.get("outcome")) for e in self.b.events
                            if e["event"] == "prompt.expired" and e["request_id"] == rid]
                self.assertEqual(observed, [("resolved", None) if pid == "ok" else ("cancelled", "uncertain")])
                self.assertEqual(len(self.shown()), n)
        self.assertEqual(len(self.gateway.find("approval.respond")), 2)

    async def test_resume_asks_only_unlocked_questions_and_never_overwrites_an_answer(self):
        for i, answered in enumerate(({"q1": "first", "q3": None}, {"q2": "[]"})):
            with self.subTest(locked=answered):
                pid = "interview" + str(i)
                requests = [{"id": pid, "method": "clarify",
                             "params": {"session_id": MAIN_RUNTIME, "questions": harness.NeedsYou.QUESTIONS,
                                        "answers": answered}}]
                await self.reopen([], open_requests=requests)
                remain = [q["qid"] for q in harness.NeedsYou.QUESTIONS if q["qid"] not in answered]
                self.gateway.answers["clarify.lock"] = lambda p: {
                    "status": "ok", "remaining": remain[remain.index(p["question_id"]) + 1:]}
                ask = [e for e in self.a.events if e["event"] == "clarify.request"][-1]
                if len(remain) == 1:
                    self.assertNotIn("questions", ask)
                    self.assertEqual(ask["question"], "Sections?")
                    value = {"answer": "[]"}
                else:
                    self.assertEqual([q["qid"] for q in ask["questions"]], remain)
                    value = {"answers": {q: "A" for q in remain}}
                result = await self.a.req("clarify.respond", bot="kami", request_id=ask["request_id"], **value)
                self.assertTrue(result["ok"])
                self.assertEqual([p["question_id"] for p in self.gateway.find("clarify.lock")
                                  if p["request_id"] == pid], remain)

    async def test_partial_locks_continue_only_on_proof_of_unattempted_questions(self):
        params = {"session_id": MAIN_RUNTIME, "questions": harness.NeedsYou.QUESTIONS}
        request = {"id": "interview", "method": "clarify", "params": params}
        self.gateway.events.put_nowait(request)
        await self.synced()
        seen = lambda: [e for e in self.a.events if e["event"] == "clarify.request"]
        rid = seen()[0]["request_id"]

        def locked(p):
            if p["question_id"] == "q1":
                return {"status": "ok", "remaining": ["q2", "q3"]}
            raise harness.GatewayRPCError("expired")
        self.gateway.answers["clarify.lock"] = locked
        result = await self.a.req("clarify.respond", bot="kami", request_id=rid, answers={"q1": "A", "q2": "B", "q3": None})
        self.assertEqual(result["error"]["code"], "uncertain")
        await self.reopen([], open_requests=[{**request, "params": {**params, "answers": {"q1": "A"}}}])
        self.assertEqual(len(seen()), 1)
        await self.reopen([], open_requests=[{**request, "params": {**params, "answers": {"q1": "A", "q2": "B"}}}])
        self.assertEqual(len(seen()), 2)
        self.assertEqual(seen()[1]["question"], "Leave anything out?")
        self.gateway.answers.pop("clarify.lock")
        answer = await self.a.req("clarify.respond", bot="kami", request_id=seen()[1]["request_id"], answer="C")
        self.assertTrue(answer["ok"])
        self.assertEqual([p["question_id"] for p in self.gateway.find("clarify.lock")], ["q1", "q2", "q3"])

    async def test_a_reordered_live_offer_requires_a_new_snapshot(self):
        rid = await self.show()
        self.gateway.push("approval.request", {**self.body, "command": "echo B"})
        self.gateway.push("approval.request", self.body)
        await self.synced()
        self.assertFalse((await self.answer(rid))["ok"])
        self.assertEqual(len(self.shown()), 1)
        await self.reopen([{**self.body, "command": "echo B"}])
        self.assertEqual(self.shown()[-1]["command"], "echo B")
        self.assertTrue((await self.answer(self.shown()[-1]["request_id"]))["ok"])
        self.assertEqual(len(self.gateway.find("approval.respond")), 1)

    async def test_a_live_change_supersedes_a_resume_already_in_transit(self):
        old = await self.show()
        snapshot = await self.gateway.rpc("session.resume", session_id=MAIN_STORED)
        rpc = self.gateway.rpc
        async def late(method, **params):
            if method == "session.resume":
                self.gateway.push("approval.request", {**self.body, "command": "echo B", "execution_generation": 4})
                await self.synced()
                return {**snapshot, "prompts": [self.body], "running": True}
            return await rpc(method, **params)
        self.gateway.rpc = late
        self.assertTrue((await self.b.req("chat.open", bot="kami"))["ok"])
        await self.synced()
        self.assertFalse((await self.answer(old))["ok"])
        self.assertEqual([e["command"] for e in self.shown()][1:], ["echo B", "echo B"])
        self.assertTrue((await self.answer(self.shown()[-1]["request_id"]))["ok"])
        self.assertEqual([p["execution_generation"] for p in self.gateway.find("approval.respond")], [4])



    async def test_the_peer_may_have_accepted_before_the_reply_socket_closed(self):
        peer = Env(profiles=("mini",))
        peer.bridge.token = "ab" * 16
        await self.enterAsyncContext(peer)
        self.assertTrue((await self.a.req("peers.attach", peer="mac", label="Mac", host="host.example",
                                          url=peer.url(token=peer.bridge.token)))["ok"])
        self.assertTrue((await self.a.req("chat.open", bot="mac:mini"))["ok"])
        g = peer.clients["mini"]
        g.push("approval.request", self.body)
        await self.a.until(lambda _: self.shown())
        rpc = g.rpc

        async def hold(method, **params):
            result = await rpc(method, **params)
            if method == "approval.respond":
                self.assertEqual(result["status"], "resolved")
                await self.env.bridge.peers["mac"].ws.close()
            return result
        g.rpc = hold
        result = await self.a.req("approval.respond", bot="mac:mini", request_id=self.shown()[0]["request_id"],
                                  choice="once")
        self.assertEqual(len(g.find("approval.respond")), 1)
        self.assertEqual(result["error"]["code"], "uncertain")


class UnstampedGateway(BridgeCase):
    async def test_an_approval_without_a_turn_number_is_never_answered_with_a_guessed_one(self):
        def resume(params):  # an older gateway's snapshot: no execution_generation anywhere
            return {"session_id": MAIN_RUNTIME, "stored_session_id": params["session_id"], "running": False,
                    "messages": [], "info": {}, "prompts": []}

        env = await self.enterAsyncContext(Env(answers={"session.resume": resume}))
        viewer = await self.open(env)
        self.assertTrue((await viewer.req("chat.open", bot="kami"))["ok"])
        gateway = env.clients["kami"]
        gateway.push("approval.request", dict(request_id="p", command="echo A", choices=["once", "deny"]))
        await viewer.until(lambda es: any(e["event"] == "approval.request" for e in es))
        rid = next(e["request_id"] for e in viewer.events if e["event"] == "approval.request")
        answer = await viewer.req("approval.respond", bot="kami", request_id=rid, choice="once")
        self.assertEqual(gateway.find("approval.respond"), [])
        self.assertEqual(answer["error"]["code"], "stale_prompt")
        await viewer.until(lambda es: any(e["event"] == "prompt.expired" and e["request_id"] == rid for e in es))


class ThreadReceipts(BridgeCase):
    async def test_an_uncertain_answer_is_not_replayed_when_the_thread_is_recreated(self):
        from test_threads import ThreadEnv, ok

        env = await self.enterAsyncContext(ThreadEnv())
        now = [500.0]
        env.bridge.clock = lambda: now[0]
        a = await self.open(env)
        ok(await a.req("chat.open", bot="kami"))
        tid = ok(await a.req("thread.create", bot="kami"))["thread"]
        ok(await a.req("chat.send", bot="kami", session=tid, text="a"))
        old = env.clients["kami"]
        body = dict(prompt_id="p", kind="approval", command="echo A", execution_generation=5, choices=["once", "deny"])
        sid = "rt-" + tid
        old.push("message.start", sid=sid, execution_generation=5)
        old.push("approval.request", body, sid=sid)
        await a.until(lambda es: "approval.request" in a.kinds())
        rid = next(e["request_id"] for e in a.events if e["event"] == "approval.request")
        old.answers["approval.respond"] = TimeoutError()
        answer = await a.req("approval.respond", bot="kami", session=tid, request_id=rid, choice="once")
        self.assertEqual(answer["error"]["code"], "uncertain")
        old.events.put_nowait(harness.GatewayClientError("gateway disconnected"))
        await a.until(lambda es: any(e.get("status") == "offline" for e in es))
        now[0] += 10.0
        b = await self.open(env)
        ok(await b.req("chat.open", bot="kami"))
        new = env.clients["kami"]
        self.assertIsNot(old, new)
        ok(await b.req("thread.list", bot="kami"))
        new.pending_prompts[tid] = [body, {**body, "prompt_id": "other", "command": "echo B"}]
        new.running.add(sid)
        ok(await b.req("thread.open", bot="kami", thread=tid))
        new.push("status.update", {"text": "synced"}, sid=sid)
        await b.until(lambda es: "status" in b.kinds())
        self.assertEqual([e["command"] for e in b.events if e["event"] == "approval.request"], ["echo B"])
        self.assertEqual(len(old.find("approval.respond") + new.find("approval.respond")), 1)
