"""Bridge-owned chat.open / thread.open read lifetime (#3281):
- One chat.open / thread.open in flight per chat (local or peer): overlapping requests coalesce onto the first so
  only one session.resume reaches Hermes and waiting prompts are replayed once.
- Phase-computed read bounds (attach + RPCs, or peer forward): multi-phase slow reads where each phase stays inside
  its limit succeed (37 s chat.open, 39 s cold thread.open), while a hung RPC or dropped gateway answers with a
  definite timeout / lost instead of hanging forever.
"""
from __future__ import annotations

import asyncio
import sys
import threading
import unittest
from contextlib import AsyncExitStack
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))

import omher_bridge as ob  # noqa: E402
from test_bridge import BridgeCase, GatewayRPCError, MAIN_RUNTIME  # noqa: E402
from test_lost_turn import LedgerEnv  # noqa: E402
from test_threads import HermesStore, ThreadEnv, ok  # noqa: E402

PEER_TOKEN = "ef" * 16


class FrozenLoopClock:
    """The running loop's clock (``loop.time``, which every asyncio timeout and sleep reads) standing still: it moves
    only by ``advance``. A slow phase is then an exact jump of loop time instead of a real sleep racing a real deadline,
    so a loaded machine cannot reorder them. Socket I/O keeps running; only timers wait for the jumps."""

    def __enter__(self):
        self.loop = asyncio.get_running_loop()
        self.start = self.now = self.loop.time()
        self.loop.time = lambda: self.now
        return self

    def __exit__(self, *exc):
        del self.loop.time  # back to the loop class's real clock

    async def advance(self, seconds: float) -> None:
        self.now += seconds
        await asyncio.sleep(0)  # every timer that came due (a deadline shorter than the jump) fires before the phase answers


def set_read_limits(bridge: ob.Bridge, rpc: float, connect: float, post: float) -> None:
    """Scaled read limits for just the reads under test: the bridge reads them at call time, so a healthy setup step
    before (or recovery step after) keeps the default limits and cannot time out on a loaded machine."""
    bridge.read_rpc_timeout, bridge.connect_timeout, bridge.read_post_timeout = rpc, connect, post


async def within_real_seconds(aw, seconds: float):
    """Await ``aw`` with a hang guard on the real clock: loop-time guards cannot fire while a ``FrozenLoopClock`` holds."""
    task = asyncio.ensure_future(aw)
    stop = threading.Event()
    guard = asyncio.ensure_future(asyncio.to_thread(stop.wait, seconds))
    try:
        await asyncio.wait({task, guard}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop.set()
        await guard
    if not task.done():
        task.cancel()
        raise AssertionError(f"no answer within {seconds} real seconds")
    return task.result()


class OpenAcrossMutation(BridgeCase):
    async def open_pair(self, peer):
        self.env = await self.enterAsyncContext(LedgerEnv())
        local = await self.enterAsyncContext(ThreadEnv()) if peer else self.env
        self.first, self.second = await self.open(local), await self.open(local)
        if peer:
            self.env.bridge.token = PEER_TOKEN
            ok(await self.first.req("peers.attach", peer="box", label="Box", host="box.example",
                                    url=self.env.url(PEER_TOKEN)))
        self.link = local.bridge.peers.get("box")
        self.bot = "box:kami" if peer else "kami"

    def hold_snapshot(self, op, *, post_read=False):
        self.held, self.release = asyncio.Event(), asyncio.Event()
        self.overlap = False
        if self.link:
            obj, attr, method = self.link, "call", op
        elif post_read:
            # The reset reads its own revision. Hold the open after its gateway read.
            obj, attr, method = self.env.bridge, "_own_acks", None
        else:
            obj, attr, method = self.env.clients["kami"], "rpc", "session.resume"
        real = getattr(obj, attr)

        async def hold(*args, **kwargs):
            if method is not None and args[0] != method:
                return await real(*args, **kwargs)
            if self.held.is_set() and not self.release.is_set():
                self.overlap = True
            result = await real(*args, **kwargs)
            self.held.set()
            await asyncio.wait_for(self.release.wait(), 5)
            return result

        setattr(obj, attr, hold)

    async def release_after_dispatch(self):
        ok(await self.second.req("hello"))
        self.release.set()

    def lost_turn(self, aid, sid=MAIN_RUNTIME):
        row = dict(sid=sid, admission_id=aid, status="unknown", execution_generation=4, text="old turn")
        self.env.ledger.rows.append(row)
        return row

    async def test_old_open_cannot_restore_an_interruption_replaced_in_the_same_chat(self):
        for peer in (False, True):
            with self.subTest(peer=peer):
                await self.open_pair(peer)
                self.lost_turn("old")
                original = ok(await self.first.req("chat.open", bot=self.bot))
                client = self.env.clients["kami"]
                self.hold_snapshot("chat.open")
                old = asyncio.create_task(self.first.req("chat.open", bot=self.bot))
                try:
                    await asyncio.wait_for(self.held.wait(), 5)
                    self.env.ledger.rows.clear()
                    client.push("session.info", {"pending": [self.lost_turn("new")]})
                    await self.second.until(lambda es: any(e["event"] == "chat.lost" for e in es), 5)
                finally:
                    self.release.set()
                previous = await old
                attempt = await self.second.req("chat.discard", bot=self.bot, expected_session_id=original["session_id"],
                                                expected_lost_ids=["old"])
                self.assertEqual((previous.get("error", {}).get("code"), attempt.get("error", {}).get("code"),
                                  len(client.find("prompt.resolve_unknown"))), ("changed", "changed", 0))
                result = ok(await self.second.req("chat.discard", bot=self.bot, expected_lost_ids=["new"]))
                self.assertEqual(result["discarded"], 1)
                self.assertEqual([p["admission_id"] for p in client.find("prompt.resolve_unknown")], ["new"])

    async def test_partial_discard_failure_cannot_restore_the_first_settled_turn(self):
        for peer in (False, True):
            with self.subTest(peer=peer):
                await self.open_pair(peer)
                self.lost_turn("first")
                self.lost_turn("second")
                ok(await self.first.req("chat.open", bot=self.bot))
                client = self.env.clients["kami"]
                rpc = client.rpc

                async def fail_second(method, **params):
                    if method == "prompt.resolve_unknown" and params["admission_id"] == "second":
                        raise GatewayRPCError("session_busy")
                    return await rpc(method, **params)

                client.rpc = fail_second
                self.hold_snapshot("chat.open")
                old = asyncio.create_task(self.first.req("chat.open", bot=self.bot))
                try:
                    await asyncio.wait_for(self.held.wait(), 5)
                    reply = await self.second.req("chat.discard", bot=self.bot, expected_lost_ids=["first", "second"])
                    self.assertEqual(reply["error"]["code"], "session_busy")
                    fresh, _ = await asyncio.gather(self.second.req("chat.open", bot=self.bot), self.release_after_dispatch())
                finally:
                    self.release.set()
                previous = await old
                self.assertEqual([r["id"] for r in ok(fresh)["lost"]], ["second"])
                self.assertEqual(previous["error"]["code"], "changed")
                self.assertEqual([p["admission_id"] for p in client.find("prompt.resolve_unknown")], ["first"])

    async def refresh(self, op, args, mutation, target, *, sibling=False):
        self.hold_snapshot(op, post_read=mutation == "chat.clear")
        client = self.env.clients["kami"]
        before = len(client.find("session.resume"))
        old = asyncio.create_task(self.first.req(op, bot=self.bot, **args))
        try:
            await asyncio.wait_for(self.held.wait(), 5)
            result = ok(await self.second.req(mutation, bot=self.bot, **target))
            if mutation == "chat.discard":
                self.assertEqual(result["discarded"], 1)
            other = {"existing_only": not args.get("existing_only")} if op == "chat.open" else args
            fresh, again, _ = await asyncio.gather(self.second.req(op, bot=self.bot, **args),
                                                   self.second.req(op, bot=self.bot, **other),
                                                   self.release_after_dispatch())
        finally:
            self.release.set()
        previous = await old
        self.assertFalse(self.overlap)
        self.assertEqual(ok(fresh), ok(again))
        expected = 1 if sibling else 2 + int(mutation == "chat.clear")
        self.assertEqual(len(client.find("session.resume")) - before, expected)
        if sibling:
            self.assertEqual(ok(previous), ok(fresh))
        else:
            self.assertEqual(previous.get("error", {}).get("code"), "changed")
        return ok(fresh)

    async def test_discard_keeps_an_unmodified_siblings_shared_read(self):
        for peer in (False, True):
            with self.subTest(peer=peer):
                await self.open_pair(peer)
                affected = ok(await self.first.req("thread.create", bot=self.bot))["thread"]
                sibling = ok(await self.first.req("thread.create", bot=self.bot))["thread"]
                self.lost_turn("lost", f"rt-{affected}")
                ok(await self.first.req("thread.open", bot=self.bot, thread=affected))
                fresh = await self.refresh("thread.open", {"thread": sibling}, "chat.discard",
                                           {"session": affected}, sibling=True)
                self.assertEqual(fresh["thread"], sibling)

    async def test_cancelled_and_timed_out_refreshes_leave_the_original_reader_alone(self):
        await self.open_pair(False)
        self.lost_turn("lost")
        ok(await self.first.req("chat.open", bot=self.bot))
        self.hold_snapshot("chat.open")
        old = asyncio.create_task(self.first.req("chat.open", bot=self.bot))
        try:
            await asyncio.wait_for(self.held.wait(), 5)
            self.assertEqual(ok(await self.second.req("chat.discard", bot=self.bot))["discarded"], 1)
            refresh = asyncio.create_task(self.env.bridge.op_chat_open({"bot": self.bot}))
            asyncio.get_running_loop().call_soon(refresh.cancel)
            with self.assertRaises(asyncio.CancelledError):
                await refresh
            set_read_limits(self.env.bridge, rpc=0.02, connect=0.02, post=0.02)
            timed_out = await self.second.req("chat.open", bot=self.bot)
            self.assertEqual(timed_out["error"]["code"], "timeout")
            self.assertFalse(old.done())
        finally:
            self.release.set()
        self.assertEqual((await old)["error"]["code"], "changed")
        self.assertEqual(ok(await self.second.req("chat.discard", bot=self.bot))["discarded"], 0)
        self.assertEqual(len(self.env.clients["kami"].find("prompt.resolve_unknown")), 1)

    async def test_clear_reads_its_revision_after_a_pending_resume(self):
        await self.open_pair(False)
        ok(await self.first.req("chat.open", bot=self.bot))
        self.hold_snapshot("chat.open")
        opened = asyncio.create_task(self.first.req("chat.open", bot=self.bot))
        try:
            await asyncio.wait_for(self.held.wait(), 5)
            clear, _ = await asyncio.gather(self.second.req("chat.clear", bot=self.bot), self.release_after_dispatch())
        finally:
            self.release.set()
        await opened
        ok(clear)
        self.assertFalse(self.overlap, "two session.resume calls were in flight for Bot Chat")

    async def test_clear_refresh_never_joins_the_old_transcript(self):
        for peer in (False, True):
            with self.subTest(peer=peer):
                await self.open_pair(peer)
                self.assertTrue(ok(await self.first.req("chat.open", bot=self.bot))["messages"])
                client = self.env.clients["kami"]

                def reset(params):
                    self.assertEqual(params["operation"], "reset")
                    client.answers["session.resume"] = {"session_id": MAIN_RUNTIME, "messages": []}
                    return {}

                client.answers["session.mutate"] = reset
                fresh = await self.refresh("chat.open", {"existing_only": True}, "chat.clear", {})
                self.assertEqual([m["text"] for m in fresh["messages"]], [])
                self.assertEqual(len(client.find("session.mutate")), 1)

    async def test_discard_refresh_never_restores_a_settled_turn(self):
        for peer in (False, True):
            for op in ("chat.open", "thread.open", "her.open"):
                with self.subTest(peer=peer, op=op):
                    await self.open_pair(peer)
                    args, target, sid = {}, {}, MAIN_RUNTIME
                    if op == "thread.open":
                        tid = ok(await self.first.req("thread.create", bot=self.bot))["thread"]
                        args, target, sid = {"thread": tid}, {"session": tid}, f"rt-{tid}"
                    elif op == "her.open":
                        sid = "companion"
                        target = {"session": sid}
                        self.env.client_kw["answers"] = {m: {"session_id": sid} for m in ("session.create", "session.resume")}
                    self.lost_turn("lost", sid)
                    self.assertTrue(ok(await self.first.req(op, bot=self.bot, **args))["lost"])
                    fresh = await self.refresh(op, args, "chat.discard", target)
                    self.assertEqual(fresh["lost"], [])
                    self.assertEqual(len(self.env.clients["kami"].find("prompt.resolve_unknown")), 1)


class ReadLifetime(BridgeCase):
    async def test_overlapping_thread_open_coalesces_to_one_session_resume(self):
        async with ThreadEnv() as env:
            s = await self.open(env)
            tid = ok(await s.req("thread.create", bot="kami", title="slow thread"))["thread"]
            ok(await s.req("chat.send", bot="kami", session=tid, text="hi"))
            c = env.clients["kami"]
            c.pending_prompts[tid] = [
                {"prompt_id": "p-th-1", "kind": "approval", "title": "Approve tool", "choices": ["once", "deny"]}
            ]
            before = len(c.find("session.resume"))
            gate = asyncio.Event()
            real = c.rpc

            async def held(method, **params):
                if method == "session.resume":
                    await gate.wait()
                return await real(method, **params)

            c.rpc = held
            observer = asyncio.ensure_future(s.req("thread.open", bot="kami", thread=tid, watch_only=True))
            r1 = asyncio.ensure_future(s.req("thread.open", bot="kami", thread=tid))
            r2 = asyncio.ensure_future(s.req("thread.open", bot="kami", thread=tid))
            for _ in range(20):
                await asyncio.sleep(0)
            gate.set()
            out1, out2 = await asyncio.wait_for(asyncio.gather(r1, r2), 5)
            self.assertEqual(ok(await observer)["title"], "")
            self.assertEqual(ok(out1)["title"], "slow thread")
            self.assertEqual(ok(out1)["thread"], tid)
            self.assertEqual(ok(out2)["thread"], tid)
            self.assertEqual(len(c.find("session.resume")) - before, 1)
            await s.until(lambda ev: any(e["event"] == "approval.request" and e.get("session") == tid for e in ev))
            await asyncio.sleep(0.05)
            approvals = [e for e in s.events if e["event"] == "approval.request" and e.get("session") == tid]
            self.assertEqual(len(approvals), 1)
            self.assertRegex(approvals[0]["request_id"], r"^ask-[0-9a-f]{32}$")
            self.assertEqual(approvals[0]["title"], "Approve tool")
            self.assertEqual(env.bridge._opening, {})

    async def test_overlapping_chat_open_coalesces_to_one_session_resume(self):
        async with ThreadEnv() as env:
            s = await self.open(env)
            # seed Bot Chat first so session.list finds it
            ok(await s.req("chat.open", bot="kami"))
            c = env.clients["kami"]
            before_list = len(c.find("session.list"))
            before_resume = len(c.find("session.resume"))
            gate = asyncio.Event()
            real = c.rpc

            async def held(method, **params):
                if method == "session.resume":
                    await gate.wait()
                return await real(method, **params)

            c.rpc = held
            r1 = asyncio.ensure_future(s.req("chat.open", bot="kami"))
            r2 = asyncio.ensure_future(s.req("chat.open", bot="kami"))
            for _ in range(20):
                await asyncio.sleep(0)
            gate.set()
            out1, out2 = await asyncio.wait_for(asyncio.gather(r1, r2), 5)
            self.assertEqual(ok(out1)["session_id"], ok(out2)["session_id"])
            self.assertEqual(len(c.find("session.list")) - before_list, 1)
            self.assertEqual(len(c.find("session.resume")) - before_resume, 1)
            self.assertEqual(env.bridge._opening, {})

    async def test_existing_only_overlap_never_blocks_full_chat_open_creation(self):
        async with ThreadEnv(bot_chat=False) as env:
            s = await self.open(env)
            await env.bridge._conn("kami")
            c = env.clients["kami"]
            gate = asyncio.Event()
            real = c.rpc

            async def held(method, **params):
                if method == "session.list":
                    await gate.wait()
                return await real(method, **params)

            c.rpc = held
            peek = asyncio.ensure_future(s.req("chat.open", bot="kami", existing_only=True))
            full = asyncio.ensure_future(s.req("chat.open", bot="kami"))
            for _ in range(20):
                await asyncio.sleep(0)
            gate.set()
            r_peek, r_full = await asyncio.wait_for(asyncio.gather(peek, full), 5)
            self.assertFalse(r_peek["ok"])
            self.assertEqual(r_peek["error"]["code"], "not_found")
            self.assertTrue(r_full["ok"])
            self.assertEqual(len(c.find("session.create")), 1)
            self.assertEqual(env.bridge._opening, {})

    async def test_overlapping_peer_chat_and_thread_open_coalesce(self):
        async with AsyncExitStack() as stack:
            local = await stack.enter_async_context(ThreadEnv(profiles=("kami",)))
            remote = ThreadEnv(HermesStore(), profiles=("mini",))
            remote.bridge = ob.Bridge(token=PEER_TOKEN, hermes_home=remote.home, gateway_factory=remote.factory, poll_s=3600)
            await stack.enter_async_context(remote)
            s = await self.open(local)
            url = f"ws://127.0.0.1:{remote.port}/?token={PEER_TOKEN}"
            ok(await s.req("peers.attach", peer="mac", label="Mac mini", host="demo@host.example", url=url))
            ok(await s.req("chat.open", bot="mac:mini"))
            tid = ok(await s.req("thread.create", bot="mac:mini", title="peer slow"))["thread"]
            c = remote.clients["mini"]
            before = len(c.find("session.resume"))
            gate = asyncio.Event()
            real = c.rpc

            async def held(method, **params):
                if method == "session.resume":
                    await gate.wait()
                return await real(method, **params)

            c.rpc = held
            observer = asyncio.ensure_future(s.req("thread.open", bot="mac:mini", thread=tid, watch_only=True))
            t1 = asyncio.ensure_future(s.req("thread.open", bot="mac:mini", thread=tid))
            t2 = asyncio.ensure_future(s.req("thread.open", bot="mac:mini", thread=tid))
            for _ in range(25):
                await asyncio.sleep(0)
            gate.set()
            o1, o2 = await asyncio.wait_for(asyncio.gather(t1, t2), 5)
            self.assertEqual(ok(await observer)["title"], "")
            self.assertEqual(ok(o1)["title"], "peer slow")
            self.assertEqual(ok(o1)["thread"], tid)
            self.assertEqual(ok(o2)["thread"], tid)
            self.assertEqual(len(c.find("session.resume")) - before, 1)
            self.assertEqual(local.bridge._opening, {})
            self.assertEqual(remote.bridge._opening, {})

    async def test_read_budget_reflects_bridge_phases(self):
        async with ThreadEnv() as env:
            b = env.bridge
            self.assertEqual(b.read_budget("thread.open", bot="kami"), ob.CONNECT_TIMEOUT + ob.READ_RPC_TIMEOUT)
            self.assertEqual(
                b.read_budget("chat.open", bot="kami"),
                ob.CONNECT_TIMEOUT + 4 * ob.READ_RPC_TIMEOUT + ob.READ_POST_TIMEOUT,
            )
            self.assertEqual(
                b.read_budget("chat.open", bot="kami", existing_only=True),
                ob.CONNECT_TIMEOUT + 2 * ob.READ_RPC_TIMEOUT + ob.READ_POST_TIMEOUT,
            )
            self.assertEqual(b.read_budget("chat.open", bot="mac:mini"), ob.PEER_CALL_TIMEOUT)
            self.assertEqual(b.read_budget("thread.open", bot="mac:mini"), ob.PEER_CALL_TIMEOUT)
            await b._conn("kami")
            self.assertEqual(b.read_budget("thread.open", bot="kami"), ob.READ_RPC_TIMEOUT)
            self.assertEqual(
                b.read_budget("chat.open", bot="kami"),
                4 * ob.READ_RPC_TIMEOUT + ob.READ_POST_TIMEOUT,
            )
            s = await self.open(env)
            ok(await s.req("chat.open", bot="kami"))
            self.assertEqual(
                b.read_budget("chat.open", bot="kami"),
                2 * ob.READ_RPC_TIMEOUT + ob.READ_POST_TIMEOUT,
            )

    async def test_hung_thread_open_answers_definite_timeout_and_recovers(self):
        env = ThreadEnv()
        env.bridge = ob.Bridge(
            token=env.bridge.token,
            hermes_home=env.home,
            gateway_factory=env.factory,
            poll_s=3600,
        )
        async with env:
            s = await self.open(env)
            tid = ok(await s.req("thread.create", bot="kami", title="hang"))["thread"]
            c = env.clients["kami"]
            real = c.rpc
            hang = True
            never = asyncio.Event()

            async def slow(method, **params):
                if method == "session.resume" and hang:
                    await never.wait()
                return await real(method, **params)

            c.rpc = slow
            # only the hung reads get the tight limits: the healthy setup and recovery run on the defaults
            set_read_limits(env.bridge, 0.06, 0.1, 0.06)
            r1, r2 = await asyncio.wait_for(
                asyncio.gather(s.req("thread.open", bot="kami", thread=tid), s.req("thread.open", bot="kami", thread=tid)),
                60,
            )
            self.assertFalse(r1["ok"])
            self.assertFalse(r2["ok"])
            self.assertEqual(r1["error"]["code"], "timeout")
            self.assertEqual(r2["error"]["code"], "timeout")
            self.assertEqual(env.bridge._opening, {})
            hang = False
            set_read_limits(env.bridge, ob.READ_RPC_TIMEOUT, ob.CONNECT_TIMEOUT, ob.READ_POST_TIMEOUT)
            self.assertEqual(ok(await s.req("thread.open", bot="kami", thread=tid))["thread"], tid)

    async def test_hung_chat_open_answers_definite_timeout_and_recovers(self):
        env = ThreadEnv()
        env.bridge = ob.Bridge(
            token=env.bridge.token,
            hermes_home=env.home,
            gateway_factory=env.factory,
            poll_s=3600,
        )
        async with env:
            s = await self.open(env)
            ok(await s.req("chat.open", bot="kami"))
            c = env.clients["kami"]
            real = c.rpc
            hang = True
            never = asyncio.Event()

            async def slow(method, **params):
                if method == "session.list" and hang:
                    await never.wait()
                return await real(method, **params)

            c.rpc = slow
            set_read_limits(env.bridge, 0.06, 0.1, 0.06)
            r1, r2 = await asyncio.wait_for(
                asyncio.gather(s.req("chat.open", bot="kami"), s.req("chat.open", bot="kami")),
                60,
            )
            self.assertEqual(r1["error"]["code"], "timeout")
            self.assertEqual(r2["error"]["code"], "timeout")
            self.assertEqual(env.bridge._opening, {})
            hang = False
            set_read_limits(env.bridge, ob.READ_RPC_TIMEOUT, ob.CONNECT_TIMEOUT, ob.READ_POST_TIMEOUT)
            self.assertTrue((await s.req("chat.open", bot="kami"))["ok"])

    async def test_gateway_drop_mid_read_answers_immediately_with_lost(self):
        env = ThreadEnv()
        env.bridge = ob.Bridge(
            token=env.bridge.token,
            hermes_home=env.home,
            gateway_factory=env.factory,
            poll_s=3600,
            read_rpc_timeout=5.0,
        )
        async with env:
            s = await self.open(env)
            tid = ok(await s.req("thread.create", bot="kami", title="drop"))["thread"]
            c = env.clients["kami"]
            started = asyncio.Event()
            real = c.rpc

            async def stuck(method, **params):
                if method == "session.resume":
                    started.set()
                    await asyncio.sleep(10)
                return await real(method, **params)

            c.rpc = stuck
            req = asyncio.ensure_future(s.req("thread.open", bot="kami", thread=tid))
            await asyncio.wait_for(started.wait(), 2)
            # simulate _pump observing disconnect while the RPC coroutine itself is stuck
            await env.bridge._drop(env.bridge.conns["kami"], reason="gateway closed")
            res = await asyncio.wait_for(req, 1.0)
            self.assertFalse(res["ok"])
            self.assertEqual(res["error"]["code"], "lost")
            self.assertEqual(env.bridge._opening, {})

    async def test_multi_phase_slow_reads_within_per_phase_limits_succeed(self):
        """Reproduces #3281's 37 s chat.open (18 s list + 19 s resume) and 39 s cold thread.open (25 s attach + 14 s
        resume) scaled to 0.4 s RPC / 0.8 s attach budgets. The slow phases run on a frozen loop clock that moves only by
        each phase's exact delay, so every phase stays inside its own limit and the sum exceeds a single RPC limit no
        matter how loaded the machine is."""
        env = ThreadEnv()
        base_factory = env.factory
        attach_delay = 0.0
        clock: FrozenLoopClock | None = None

        async def slow_factory(stack, path, **kw):
            if attach_delay:
                await clock.advance(attach_delay)
            return await base_factory(stack, path, **kw)

        env.bridge = ob.Bridge(
            token=env.bridge.token,
            hermes_home=env.home,
            gateway_factory=slow_factory,
            poll_s=3600,
        )
        async with env:
            s = await self.open(env)
            ok(await s.req("chat.open", bot="kami"))
            tid = ok(await s.req("thread.create", bot="kami", title="slow cold"))["thread"]
            set_read_limits(env.bridge, 0.40, 0.80, 0.40)  # the healthy setup above ran on the default limits
            c = env.clients["kami"]
            real = c.rpc

            # 1) chat.open: session.list (0.24 s) + session.resume (0.26 s) = 0.50 s > single RPC limit (0.40 s)
            async def slow_chat(method, **params):
                if method == "session.list":
                    await clock.advance(0.24)
                elif method == "session.resume":
                    await clock.advance(0.26)
                return await real(method, **params)

            c.rpc = slow_chat
            with FrozenLoopClock() as clock:
                res = await within_real_seconds(s.req("chat.open", bot="kami"), 30)
            self.assertTrue(res["ok"], res)
            self.assertAlmostEqual(clock.now - clock.start, 0.50)  # more than one 0.40 s RPC limit

            # 2) cold thread.open: attach (0.36 s < 0.80 s) + session.resume (0.20 s < 0.40 s) = 0.56 s > single RPC limit
            await env.bridge._drop(env.bridge.conns["kami"], emit=False)
            env.bridge.conns["kami"].failed_at = 0.0
            env.bridge.conns["kami"].threads[tid] = {"id": tid, "title": ob.THREAD_PREFIX + "slow cold", "started_at": 1.0}
            attach_delay = 0.36
            orig_factory = slow_factory

            async def cold_factory(stack, path, **kw):
                client = await orig_factory(stack, path, **kw)
                orig_rpc = client.rpc

                async def slow_resume(method, **params):
                    if method == "session.resume":
                        await clock.advance(0.20)
                    return await orig_rpc(method, **params)

                client.rpc = slow_resume
                return client

            env.bridge.gateway_factory = cold_factory
            with FrozenLoopClock() as clock:
                res2 = await within_real_seconds(s.req("thread.open", bot="kami", thread=tid), 30)
            self.assertTrue(res2["ok"], res2)
            self.assertAlmostEqual(clock.now - clock.start, 0.56)
            self.assertEqual(res2["result"]["thread"], tid)

    async def test_overlapping_cold_thread_open_during_gateway_attach_resumes_once(self):
        env = ThreadEnv()
        base_factory = env.factory
        gate = asyncio.Event()
        hold_attach = False

        async def gated_factory(stack, path, **kw):
            if hold_attach:
                await gate.wait()
            return await base_factory(stack, path, **kw)

        env.bridge = ob.Bridge(token=env.bridge.token, hermes_home=env.home, gateway_factory=gated_factory, poll_s=3600)
        async with env:
            s = await self.open(env)
            tid = ok(await s.req("thread.create", bot="kami", title="cold overlap"))["thread"]
            await env.bridge._drop(env.bridge.conns["kami"], emit=False)
            env.bridge.conns["kami"].failed_at = 0.0
            env.bridge.conns["kami"].threads[tid] = {"id": tid, "title": ob.THREAD_PREFIX + "cold overlap", "started_at": 1.0}
            hold_attach = True
            r1 = asyncio.ensure_future(s.req("thread.open", bot="kami", thread=tid))
            r2 = asyncio.ensure_future(s.req("thread.open", bot="kami", thread=tid))
            for _ in range(20):
                await asyncio.sleep(0)
            gate.set()
            out1, out2 = await asyncio.wait_for(asyncio.gather(r1, r2), 5)
            self.assertEqual(ok(out1)["thread"], tid)
            self.assertEqual(ok(out2)["thread"], tid)
            self.assertEqual(len(env.clients["kami"].find("session.resume")), 1)
            self.assertEqual(env.bridge._opening, {})

    async def test_hung_peer_chat_open_answers_definite_timeout_within_peer_budget(self):
        """The healthy first open runs on the default peer budget; only the stalled one gets 0.08 s. The remote bridge's
        own read limits are an hour and its resume never answers, so a timeout can only come from the peer budget."""
        async with AsyncExitStack() as stack:
            local = ThreadEnv(profiles=("kami",))
            local.bridge = ob.Bridge(
                token=local.bridge.token,
                hermes_home=local.home,
                gateway_factory=local.factory,
                poll_s=3600,
            )
            await stack.enter_async_context(local)
            remote = ThreadEnv(HermesStore(), profiles=("mini",))
            remote.bridge = ob.Bridge(token=PEER_TOKEN, hermes_home=remote.home, gateway_factory=remote.factory, poll_s=3600,
                                      read_rpc_timeout=3600.0, read_post_timeout=3600.0)
            await stack.enter_async_context(remote)
            never = asyncio.Event()
            stack.callback(never.set)  # the stalled remote resume ends with the test
            s = await self.open(local)
            url = f"ws://127.0.0.1:{remote.port}/?token={PEER_TOKEN}"
            ok(await s.req("peers.attach", peer="mac", label="Mac mini", host="demo@host.example", url=url))
            ok(await s.req("chat.open", bot="mac:mini"))
            c = remote.clients["mini"]
            real = c.rpc

            async def stall(method, **params):
                if method == "session.resume":
                    await never.wait()
                return await real(method, **params)

            c.rpc = stall
            local.bridge.peer_call_timeout = 0.08
            r1, r2 = await asyncio.wait_for(
                asyncio.gather(s.req("chat.open", bot="mac:mini"), s.req("chat.open", bot="mac:mini")),
                60,
            )
            self.assertEqual(r1["error"]["code"], "timeout")
            self.assertEqual(r2["error"]["code"], "timeout")
            self.assertEqual(local.bridge._opening, {})


if __name__ == "__main__":
    unittest.main()
