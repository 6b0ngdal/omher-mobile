"""Streamed answer text reaches each socket in fewer frames, never out of order and never late at a turn's end.

A conversation's first ``delta`` after a quiet spell goes out at once; the deltas that follow within
``DELTA_WINDOW`` go out as one frame with their texts joined. Any other frame for a socket (another event of any chat,
a reply, a new socket joining) sends every held text first, so each socket reads a chat's text before that chat's
``message``, ``tool.start`` and ``turn.end``, and a turn that ends inside a window loses nothing.
"""
from __future__ import annotations

import asyncio
import unittest
from unittest import mock

from test_bridge import HANG_GUARD_S, BridgeCase, Env, ob

# a window no test outlives: held text leaves only because another frame goes first
LONG = 30.0


def deltas(s, bot="kami") -> list[str]:
    return [e["text"] for e in s.events if e["event"] == "delta" and e["bot"] == bot]


class DeltaFrames(BridgeCase):
    async def _open(self, env, n=1):
        sockets = [await self.open(env) for _ in range(n)]
        self.assertTrue((await sockets[0].req("chat.open", bot="kami"))["ok"])
        return sockets, env.clients["kami"]

    async def test_a_burst_arrives_in_fewer_frames_with_the_same_text_in_order(self):
        async with Env() as env:
            (s1, s2), c = await self._open(env, 2)
            c.push("message.start", {})
            words = [f"w{i} " for i in range(200)]
            for w in words:
                c.push("message.delta", {"text": w})
            c.push("message.complete", {"text": "".join(words), "status": "complete"})
            for s in (s1, s2):
                await s.until(lambda ev: any(e["event"] == "turn.end" for e in ev))
                self.assertEqual("".join(deltas(s)), "".join(words))
                self.assertEqual(deltas(s)[0], words[0])  # the first token is not held
                self.assertLess(len(deltas(s)), len(words) // 4)
                kinds = [e["event"] for e in s.events if e["event"] in ("delta", "message", "turn.end")]
                self.assertEqual(kinds[-2:], ["message", "turn.end"])
                self.assertNotIn("delta", kinds[kinds.index("message"):])
            self.assertEqual(deltas(s1), deltas(s2))

    async def test_a_tool_step_sends_the_text_before_it_first(self):
        async with Env() as env:
            (s,), c = await self._open(env)
            c.push("message.start", {})
            for w in ("a", "b", "c"):
                c.push("message.delta", {"text": w})
            c.push("tool.start", {"tool_id": "t1", "name": "terminal", "args": {"command": "ls"}})
            c.push("message.delta", {"text": "d"})
            c.push("message.complete", {"text": None, "status": "complete"})
            await s.until(lambda ev: any(e["event"] == "turn.end" for e in ev))
            ev = [e for e in s.events if e["event"] in ("delta", "tool.start")]
            cut = [e["event"] for e in ev].index("tool.start")
            self.assertEqual("".join(e["text"] for e in ev[:cut]), "abc")
            self.assertEqual("".join(e["text"] for e in ev[cut + 1:]), "d")

    async def test_a_turn_that_goes_quiet_inside_a_window_still_sends_its_last_text(self):
        async with Env() as env:
            (s,), c = await self._open(env)
            c.push("message.start", {})
            for w in ("x", "y", "z"):
                c.push("message.delta", {"text": w})
            await s.until(lambda ev: "".join(deltas(s)) == "xyz")

    @mock.patch.object(ob, "DELTA_WINDOW", LONG)
    async def test_a_reply_follows_the_text_streamed_before_it(self):
        async with Env() as env:
            (s,), c = await self._open(env)
            c.push("message.start", {})
            c.push("message.delta", {"text": "one "})
            await s.until(lambda ev: deltas(s) == ["one "])
            c.push("message.delta", {"text": "two "})
            c.push("message.delta", {"text": "three"})
            await self._until_held(env)
            self.assertTrue((await s.req("hello"))["ok"])
            self.assertEqual("".join(deltas(s)), "one two three")

    @mock.patch.object(ob, "DELTA_WINDOW", LONG)
    async def test_a_socket_that_joins_mid_window_reads_only_what_follows(self):
        async with Env() as env:
            (s1,), c = await self._open(env)
            c.push("message.start", {})
            c.push("message.delta", {"text": "early "})
            c.push("message.delta", {"text": "held "})
            await self._until_held(env)
            s2 = await self.open(env)
            await s1.until(lambda ev: "".join(deltas(s1)) == "early held ")
            c.push("message.delta", {"text": "late"})
            c.push("message.complete", {"text": None, "status": "complete"})
            for s in (s1, s2):
                await s.until(lambda ev: any(e["event"] == "turn.end" for e in ev))
            self.assertEqual("".join(deltas(s2)), "late")
            self.assertEqual("".join(deltas(s1)), "early held late")

    async def test_segments_and_chats_keep_their_own_text(self):
        async with Env(("kami", "deepseek")) as env:
            s = await self.open(env)
            for bot in ("kami", "deepseek"):
                self.assertTrue((await s.req("chat.open", bot=bot))["ok"])
            k, d = env.clients["kami"], env.clients["deepseek"]
            for c in (k, d):
                c.push("message.start", {})
            for i in range(20):
                k.push("message.delta", {"text": f"k{i} ", "turn_id": "t", "segment": 0 if i < 10 else 1})
                d.push("message.delta", {"text": f"d{i} "})
            for c in (k, d):
                c.push("message.complete", {"text": "done", "status": "complete"})
            await s.until(lambda ev: sum(e["event"] == "turn.end" for e in ev) == 2)
            self.assertEqual("".join(deltas(s, "deepseek")), "".join(f"d{i} " for i in range(20)))
            ks = [e for e in s.events if e["event"] == "delta" and e["bot"] == "kami"]
            self.assertEqual("".join(e["text"] for e in ks), "".join(f"k{i} " for i in range(20)))
            for e in ks:  # a frame never mixes two segments
                segments = {"progress-t-0" if int(w[1:]) < 10 else "progress-t-1" for w in e["text"].split()}
                self.assertEqual(segments, {e["segment_id"]}, e)
            for bot in ("kami", "deepseek"):
                kinds = [e["event"] for e in s.events if e["bot"] == bot and e["event"] in ("delta", "message", "turn.end")]
                self.assertNotIn("delta", kinds[kinds.index("message"):])

    async def _until_held(self, env):
        async with asyncio.timeout(HANG_GUARD_S):
            while not any(entry[2] for entry in env.bridge._held_deltas.values()):
                await asyncio.sleep(0.001)


if __name__ == "__main__":
    unittest.main()
