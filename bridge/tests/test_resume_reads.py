"""Bridge reads of a chat's snapshot carry no more transcript than the question needs.

Opening the Bot Chat (entering it, a peek, a phone reconnect) always reads its transcript: Hermes can rewrite stored
rows in place without moving anything a snapshot carries (no field of ``session.resume``'s answer follows the store's
``transcript_revision``), so no earlier read can stand for the rows as they are now.

A resume asked only for the revision, generation, running state or model (the model picker, a model or effort switch,
a mutation's fences, the readiness fallback) leaves the transcript out with ``omit_messages`` when the gateway is
Hermes' canonical one, and stays a full resume on any other gateway or one whose contract refuses the key. The
picker's current model is still the session's live one (rule 71's picker reads it from the snapshot's info).
"""
from __future__ import annotations

import asyncio
import gc
import threading
import time
import unittest
import weakref
from unittest import mock

from test_bridge import HANG_GUARD_S, MAIN_STORED, BridgeCase, Env, ob


def omitted(client) -> list[bool]:
    return [p.get("omit_messages") is True for p in client.find("session.resume")]


class MetadataResumes(BridgeCase):
    async def test_picker_and_switch_ask_a_canonical_gateway_for_no_transcript(self):
        async with Env(epoch=1) as env:
            s = await self.open(env)
            self.assertTrue((await s.req("chat.open", bot="kami"))["ok"])
            c = env.clients["kami"]
            c.model_info["model"] = "live-model"
            r = await s.req("models.options", bot="kami")
            self.assertEqual(r["result"]["current"]["model"], "live-model")
            r = await s.req("chat.set_model", bot="kami", model="x", provider="claude-proxy", reasoning="low")
            self.assertTrue(r["ok"], r)
            self.assertEqual(c.find("session.resume")[0], {"session_id": MAIN_STORED})  # the open reads the transcript
            self.assertEqual(omitted(c), [False, True, True, True, True])
            fences = {(m["expected_revision"], m["expected_generation"]) for m in c.find("session.mutate")}
            self.assertEqual(fences, {(7, 3)})

    async def test_readiness_fallback_asks_for_no_transcript(self):
        async with Env(epoch=1, ready=[{"ok": False, "provider": "p", "model": "m", "error": "no key"}]) as env:
            s = await self.open(env)
            await s.req("chat.open", bot="kami")
            c = env.clients["kami"]
            c.model_info.update(model="own-model", provider="own-prov")
            r = await s.req("bots.ready", bot="kami")
            self.assertEqual((r["result"]["ok"], r["result"]["model"]), (False, "m"))
            self.assertEqual(omitted(c), [False, True])

    async def test_a_gateway_that_refuses_the_key_gets_full_resumes_from_then_on(self):
        async with Env(epoch=1, omit_refused=True) as env:
            s = await self.open(env)
            await s.req("chat.open", bot="kami")
            c = env.clients["kami"]
            c.model_info["model"] = "live-model"
            for _ in range(2):
                r = await s.req("models.options", bot="kami")
                self.assertEqual(r["result"]["current"]["model"], "live-model")
            r = await s.req("chat.set_model", bot="kami", reasoning="low")
            self.assertTrue(r["ok"], r)
            self.assertEqual(omitted(c), [False, True, False, False, False, False])

    async def test_a_gateway_that_is_not_canonical_is_never_asked(self):
        for kw in ({}, {"legacy": True, "epoch": None}):
            with self.subTest(**kw):
                async with Env(**kw) as env:
                    s = await self.open(env)
                    await s.req("chat.open", bot="kami")
                    await s.req("models.options", bot="kami")
                    await s.req("models.options", bot="kami")
                    c = env.clients["kami"]
                    self.assertEqual(len(c.find("session.resume")), 3)
                    self.assertFalse(any(omitted(c)))



class TranscriptReads(BridgeCase):
    async def test_every_open_reads_the_transcript_and_answers_the_same(self):
        for kw in ({"epoch": 1}, {}, {"epoch": 1, "omit_refused": True}):
            with self.subTest(**kw):
                async with Env(**kw) as env:
                    s = await self.open(env)
                    first = (await s.req("chat.open", bot="kami"))["result"]
                    peek = (await s.req("chat.open", bot="kami", existing_only=True))["result"]
                    again = (await s.req("chat.open", bot="kami"))["result"]
                    self.assertEqual(omitted(env.clients["kami"]), [False, False, False])
                    for r in (peek, again):
                        self.assertEqual(r["messages"], first["messages"])
                        self.assertEqual((r["clear_version"], r["history_id"], r["running"]),
                                         (first["clear_version"], first["history_id"], first["running"]))

    async def test_a_row_rewritten_in_place_shows_on_the_next_open(self):
        """Hermes can rewrite stored rows in place outside a turn (a held reply settled visible after its automation's
        admission, another process with the store open): the epoch, revision and generation a snapshot carries stay
        where they were, and only the store's ``transcript_revision``, which no snapshot carries, moves. The next
        open shows the rows as they are now."""
        async with Env(epoch=1) as env:
            s = await self.open(env)
            first = (await s.req("chat.open", bot="kami"))["result"]
            self.assertEqual([m["text"] for m in first["messages"]], ["hi", "hello"])
            c = env.clients["kami"]

            def rewritten(params):
                snap = c.resume_snapshot(params)
                snap["messages"] = [{**r, "text": "hello again"} if r.get("row_id") == 3 else r for r in snap["messages"]]
                return snap
            c.answers["session.resume"] = rewritten
            again = (await s.req("chat.open", bot="kami"))["result"]
            self.assertEqual([m["text"] for m in again["messages"]], ["hi", "hello again"])
            self.assertEqual((again["clear_version"], again["history_id"]), (first["clear_version"], first["history_id"]))

    async def test_no_transcript_outlives_the_open_that_read_it(self):
        """A 20,000-row Bot Chat is about 13 MB of objects on the bridge; three of them kept after their opens made each
        full garbage collection four times longer. Once chat.open answered, nothing holds the rows it read."""
        class Rows(list):
            pass
        async with Env(epoch=1) as env:
            s = await self.open(env)
            self.assertTrue((await s.req("chat.open", bot="kami"))["ok"])
            c = env.clients["kami"]
            read = []

            def tracked(params):
                snap = c.resume_snapshot(params)
                rows = Rows(snap["messages"])
                read.append(weakref.ref(rows))
                return {**snap, "messages": rows}
            c.answers["session.resume"] = tracked
            for _ in range(2):
                self.assertTrue((await s.req("chat.open", bot="kami"))["ok"])
            gc.collect()
            self.assertEqual(len(read), 2)
            self.assertEqual([ref() for ref in read], [None, None])

    async def test_a_long_drawing_is_not_cut_by_the_bound_on_file_reads(self):
        """The 5 s post-read bound is for the receipt and name files; drawing a long transcript is CPU, and on a busy
        computer it may take longer than that. It never counted when it ran on the loop and must not now."""
        draw = ob.chat_messages

        def slow(*a, **kw):
            time.sleep(0.5)
            return draw(*a, **kw)
        async with Env(epoch=1) as env:
            s = await self.open(env)
            env.bridge.read_post_timeout = 0.2
            with mock.patch.object(ob, "chat_messages", slow):
                r = await s.req("chat.open", bot="kami")
            self.assertTrue(r["ok"], r)
            self.assertEqual([m["text"] for m in r["result"]["messages"]], ["hi", "hello"])

            def stuck(*a):
                time.sleep(0.5)
                return {}
            with mock.patch.object(env.bridge, "_senders", stuck):
                r = await s.req("chat.open", bot="kami")
            self.assertEqual(r["error"]["code"], "timeout")  # a slow file read is still bounded

    async def test_a_clear_gives_the_next_open_a_new_history(self):
        async with Env(epoch=1) as env:
            s = await self.open(env)
            r = (await s.req("chat.open", bot="kami"))["result"]
            self.assertTrue((await s.req("chat.clear", bot="kami", expected_session_id=r["session_id"],
                                         expected_clear_version=r["clear_version"]))["ok"])
            r2 = (await s.req("chat.open", bot="kami"))["result"]
            self.assertFalse(omitted(env.clients["kami"])[-1])
            self.assertNotEqual(r2["history_id"], r["history_id"])

    async def test_a_clear_racing_an_open_never_answers_the_old_transcript_as_current(self):
        async with Env(epoch=1) as env:
            s, other = await self.open(env), await self.open(env)
            before = (await s.req("chat.open", bot="kami"))["result"]
            c, b = env.clients["kami"], env.bridge
            entered, gate = threading.Event(), threading.Event()
            senders = b._senders

            def held(*a):  # the open, past its snapshot, waits here while the clear runs
                entered.set()
                gate.wait(10)
                return senders(*a)
            with mock.patch.object(b, "_senders", held):
                opening = asyncio.ensure_future(s.req("chat.open", bot="kami"))
                try:
                    async with asyncio.timeout(HANG_GUARD_S):
                        while not entered.is_set():
                            await asyncio.sleep(0.01)
                    cleared = await other.req("chat.clear", bot="kami", expected_session_id=before["session_id"])
                    self.assertTrue(cleared["ok"], cleared)
                finally:
                    gate.set()
                opened = await opening
            self.assertEqual(opened["error"]["code"], "changed")
            after = (await s.req("chat.open", bot="kami"))["result"]
            self.assertNotEqual(after["history_id"], before["history_id"])
            self.assertFalse(omitted(c)[-1])


if __name__ == "__main__":
    unittest.main()
