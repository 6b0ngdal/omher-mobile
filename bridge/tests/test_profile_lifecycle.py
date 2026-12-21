"""Overlapping profile actions through two local WebSocket viewers. All command runners are injected."""
from __future__ import annotations

import asyncio
import sys
import threading
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_bridge import BridgeCase, Env, GatewayClientError, ob  # noqa: E402


class HoldFirst:
    """Pause just the first invocation of a synchronous owner or command fake."""

    def __init__(self, value):
        self.value = value
        self.entered, self.release = threading.Event(), threading.Event()

    def __call__(self, *args):
        if not self.entered.is_set():
            self.entered.set()
            if not self.release.wait(10):
                raise AssertionError("owner fake left waiting")
        return self.value

    async def wait(self):
        if not await asyncio.to_thread(self.entered.wait, 5):
            raise AssertionError("owner fake was not reached")


class ProfileCase(BridgeCase):
    async def asyncSetUp(self):
        self.env = env = await self.enterAsyncContext(Env(("kami", "friren")))
        self.first, self.second = await self.open(env), await self.open(env)
        self.bridge = env.bridge
        self.assertTrue((await self.first.req("chat.open", bot="kami"))["ok"])
        self.original = env.clients["kami"]
        self.enterContext(patch.object(ob, "hermes_path", return_value="/stub/owner"))
        self.pid = self.enterContext(patch.object(ob, "_hermes_gateway_pid", return_value=None))
        self.create = self.enterContext(patch.object(ob, "run_hermes_profile_create", return_value=(1, "refused")))
        self.delete = self.enterContext(patch.object(ob, "run_hermes_profile_delete", return_value=(1, "refused")))
        self.purge = self.enterContext(patch.object(ob, "run_hermes_purge_identity", return_value=(1, "pending")))
        self.restart = self.enterContext(patch.object(ob, "run_hermes_restart", return_value={"outcome": "failed"}))
        self.host = self.enterContext(patch.object(ob, "gateway_of", return_value="default"))
        self.scope = self.enterContext(patch.object(ob, "gateway_bots",
                                                   return_value=[dict(name="kami"), dict(name="friren")]))
        self.enterContext(patch.object(ob, "RESTART_POLL", 0.01))

    def busy(self, reply):
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"]["code"], "busy")


class RestartLifecycle(ProfileCase):
    async def test_one_host_is_reserved_before_collecting_its_bots(self):
        hold = HoldFirst(self.scope.return_value)
        self.scope.side_effect = hold
        first = asyncio.create_task(self.first.req("bots.restart", bot="kami"))
        try:
            await hold.wait()
            during = await self.second.req("bots.restart", bot="friren")
        finally:
            hold.release.set()
        self.assertEqual((await first)["result"]["outcome"], "failed")
        self.busy(during)
        self.assertEqual(self.restart.call_count, 1)
        self.assertEqual(self.scope.call_count, 1)
        self.assertEqual((await self.second.req("bots.restart", bot="friren"))["result"]["outcome"], "failed")
        self.assertEqual(self.restart.call_count, 2)

    async def test_one_restart_owns_the_host_until_its_reconnections_finish(self):
        entered, release = asyncio.Event(), asyncio.Event()
        real = self.bridge._reattach

        async def hold(names):
            entered.set()
            await release.wait()
            await real(names)

        self.restart.return_value = {"outcome": "ok"}
        with patch.object(self.bridge, "_reattach", side_effect=hold):
            self.assertEqual((await self.first.req("bots.restart", bot="kami"))["result"]["outcome"], "ok")
            try:
                await asyncio.wait_for(entered.wait(), 5)
                second = await self.second.req("bots.restart", bot="friren")
            finally:
                release.set()
            await self.first.until(lambda es: sum(e["event"] == "bot.restarted" for e in es) >= 2, 5)
        self.busy(second)
        self.assertEqual(self.restart.call_count, 1)
        self.restart.return_value = {"outcome": "failed"}
        self.assertEqual((await self.second.req("bots.restart", bot="kami"))["result"]["outcome"], "failed")

    async def test_new_restart_after_discovery_or_command_error(self):
        self.scope.side_effect = OSError("no process list")
        self.assertFalse((await self.first.req("bots.restart", bot="kami"))["ok"])
        self.scope.side_effect = None
        self.restart.side_effect = OSError("no command")
        self.assertFalse((await self.first.req("bots.restart", bot="kami"))["ok"])
        self.restart.side_effect = None
        self.assertEqual((await self.second.req("bots.restart", bot="kami"))["result"]["outcome"], "failed")
        self.assertEqual(self.restart.call_count, 2)

    async def test_deletion_of_a_served_bot_waits_for_its_restart(self):
        hold = HoldFirst({"outcome": "failed"})
        self.restart.side_effect = hold
        first = asyncio.create_task(self.first.req("bots.restart", bot="kami"))
        try:
            await hold.wait()
            during = await self.second.req("bots.delete", bot="friren", confirm="friren")
        finally:
            hold.release.set()
        self.assertEqual((await first)["result"]["outcome"], "failed")
        self.busy(during)
        self.delete.assert_not_called()

    async def test_cancelling_a_waiter_cannot_release_a_still_running_command(self):
        hold = HoldFirst({"outcome": "failed"})
        self.restart.side_effect = hold
        task = asyncio.create_task(self.bridge.op_bots_restart({"bot": "kami"}))
        try:
            await hold.wait()
            task.cancel()
            await asyncio.sleep(0)
            during = await self.second.req("bots.restart", bot="friren")
        finally:
            hold.release.set()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.busy(during)
        self.assertEqual(self.restart.call_count, 1)
        self.assertEqual((await self.second.req("bots.restart", bot="kami"))["result"]["outcome"], "failed")


class DeleteLifecycle(ProfileCase):
    def remove(self, viewer, name="kami"):
        return viewer.req("bots.delete", bot=name, confirm=name)

    def simulate_delete(self, *args):
        (self.env.home / "profiles" / "kami").rename(self.env.home / "removed")
        return 0, "Profile 'kami' deleted.\nhermes profile purge-identity kami"

    def new_profile(self, name):
        path = self.env.home / "profiles" / name
        path.mkdir()
        (path / "config.yaml").write_text("model: new-profile\n")

    async def test_one_delete_owns_the_pid_check_and_readback(self):
        for check in (self.pid, self.enterContext(patch.object(ob, "profile_deleted", return_value=False))):
            with self.subTest(check=check):
                self.delete.reset_mock()
                check.side_effect = hold = HoldFirst(check.return_value)
                pending = asyncio.create_task(self.remove(self.first))
                try:
                    await hold.wait()
                    second = await self.remove(self.second)
                finally:
                    hold.release.set()
                self.assertEqual((await pending)["result"]["outcome"], "failed")
                self.busy(second)
                self.assertEqual(self.delete.call_count, 1)
        self.assertEqual((await self.remove(self.first))["result"]["outcome"], "failed")

    async def test_send_during_delete_is_refused_only_for_this_profile(self):
        self.delete.side_effect = hold = HoldFirst(self.delete.return_value)
        first = asyncio.create_task(self.remove(self.first))
        try:
            await hold.wait()
            during = await self.second.req("chat.send", bot="kami", text="late")
            other = await self.second.req("chat.send", bot="friren", text="other")
            restart = await self.second.req("bots.restart", bot="friren")
        finally:
            hold.release.set()
        self.assertEqual((await first)["result"]["outcome"], "failed")
        self.busy(during)
        self.busy(restart)
        self.restart.assert_not_called()
        self.assertTrue(other["ok"])
        self.assertEqual(len(self.env.clients["friren"].find("prompt.submit")), 1)
        self.assertTrue((await self.second.req("chat.send", bot="kami", text="after"))["ok"])
        self.assertEqual([p["text"] for p in self.original.find("prompt.submit")], ["after"])

    async def test_already_preparing_a_message_cannot_submit_it_during_delete(self):
        self.delete.side_effect = hold = HoldFirst(self.delete.return_value)
        preparing = HoldFirst([])
        with patch.object(ob, "term_link_blocks", side_effect=preparing):
            send = asyncio.create_task(self.first.req("chat.send", bot="kami", text="late"))
            try:
                await preparing.wait()
                delete = asyncio.create_task(self.remove(self.second))
                await hold.wait()
                preparing.release.set()
                result = await send
            finally:
                preparing.release.set()
                hold.release.set()
        self.assertEqual((await delete)["result"]["outcome"], "failed")
        self.assertFalse(result["ok"])
        self.assertEqual(self.original.find("prompt.submit"), [])

    async def test_delete_is_refused_through_submission_before_the_turn_starts(self):
        entered, release = asyncio.Event(), asyncio.Event()
        real = self.original.rpc

        async def hold(method, **params):
            if method == "prompt.submit":
                entered.set()
                await release.wait()
            return await real(method, **params)

        self.original.rpc = hold
        first = asyncio.create_task(self.first.req("chat.send", bot="kami", text="pending"))
        try:
            await asyncio.wait_for(entered.wait(), 5)
            during = await self.remove(self.second)
        finally:
            release.set()
        self.assertTrue((await first)["ok"])
        self.busy(during)
        self.delete.assert_not_called()

    async def test_delete_is_refused_while_a_connection_is_being_established(self):
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold(*args, **kwargs):
            entered.set()
            await release.wait()
            return await self.env.factory(*args, **kwargs)

        with patch.object(self.bridge, "gateway_factory", new=hold):
            opening = asyncio.create_task(self.first.req("chat.open", bot="friren"))
            try:
                await asyncio.wait_for(entered.wait(), 5)
                during = await self.remove(self.second, "friren")
            finally:
                release.set()
            self.assertTrue((await opening)["ok"])
        self.busy(during)
        self.delete.assert_not_called()

    async def test_a_failed_settlement_never_reuses_the_removed_profiles_connection(self):
        self.delete.side_effect = self.simulate_delete
        self.assertEqual((await self.remove(self.first))["result"]["outcome"], "failed")
        self.assertEqual(self.purge.call_count, 1)
        self.new_profile("kami")
        self.assertTrue((await self.second.req("chat.send", bot="kami", text="new"))["ok"])
        self.assertEqual(self.original.find("prompt.submit"), [])
        self.assertIsNot(self.original, self.env.clients["kami"])
        self.assertEqual([p["text"] for p in self.env.clients["kami"].find("prompt.submit")], ["new"])

    async def test_old_discovery_cannot_attach_a_replacement_profile(self):
        entered, release = asyncio.Event(), asyncio.Event()
        calls = []

        async def hold(_):
            calls.append(asyncio.current_task())
            entered.set()
            await release.wait()
            return "previous-owner"

        self.delete.side_effect = self.simulate_delete
        self.purge.return_value = (0, "Session/routing identity purged: kami")
        with patch.object(self.bridge, "gateway_probe", new=hold), patch.object(ob, "RECOVER_POLL", (0.01, 0.01)):
            self.original.events.put_nowait(GatewayClientError("disconnected"))
            try:
                await asyncio.wait_for(entered.wait(), 5)
                self.assertEqual((await self.remove(self.first))["result"]["outcome"], "ok")
                self.new_profile("kami")
            finally:
                release.set()
            await asyncio.wait_for(calls[0], 5)
        self.assertEqual(self.env.connects, ["kami"])
        self.assertTrue((await self.second.req("chat.open", bot="kami"))["ok"])
        self.assertEqual(self.env.endpoints, [None, None])

    async def test_creation_cannot_reuse_a_name_during_identity_settlement(self):
        self.delete.side_effect = self.simulate_delete
        self.purge.side_effect = hold = HoldFirst(self.purge.return_value)
        first = asyncio.create_task(self.remove(self.first))
        try:
            await hold.wait()
            create = await self.second.req("bots.create", name="kami")
        finally:
            hold.release.set()
        self.assertEqual((await first)["result"]["outcome"], "failed")
        self.busy(create)
        self.create.assert_not_called()

    async def test_newly_published_profile_cannot_be_deleted_until_creation_finishes(self):
        hold = HoldFirst((0, "Profile 'alternate' created at its profile home"))

        def publish(*args):
            self.new_profile("alternate")
            return hold()

        self.create.side_effect = publish
        create = asyncio.create_task(self.first.req("bots.create", name="alternate"))
        try:
            await hold.wait()
            during = await self.remove(self.second, "alternate")
        finally:
            hold.release.set()
        self.assertEqual((await create)["result"]["outcome"], "ok")
        self.busy(during)
        self.delete.assert_not_called()

    async def test_cancelled_waiter_still_holds_name_until_delete_stops(self):
        self.delete.side_effect = hold = HoldFirst(self.delete.return_value)
        task = asyncio.create_task(self.bridge.op_bots_delete(dict(bot="kami", confirm="kami")))
        try:
            await hold.wait()
            task.cancel()
            await asyncio.sleep(0)
            during = await self.remove(self.second)
        finally:
            hold.release.set()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.busy(during)
        self.assertEqual(self.delete.call_count, 1)
        self.assertEqual((await self.remove(self.second))["result"]["outcome"], "failed")

    async def test_confirmation_does_not_authorize_a_replacement_during_the_pid_check(self):
        self.pid.side_effect = hold = HoldFirst(None)
        first = asyncio.create_task(self.remove(self.first))
        try:
            await hold.wait()
            self.simulate_delete()
            self.new_profile("kami")
        finally:
            hold.release.set()
        result = await first
        self.assertFalse(result["ok"])
        self.delete.assert_not_called()
        self.assertTrue((await self.second.req("chat.send", bot="kami", text="new"))["ok"])
        self.assertEqual(self.original.find("prompt.submit"), [])

    async def test_unconfirmed_removal_still_retires_the_old_connection(self):
        def replace(*args):
            self.simulate_delete()
            self.new_profile("kami")
            return 1, "stopped"

        self.delete.side_effect = replace
        self.assertEqual((await self.remove(self.first))["result"]["outcome"], "failed")
        self.purge.assert_not_called()
        self.assertTrue((await self.second.req("chat.send", bot="kami", text="new"))["ok"])
        self.assertEqual(self.original.find("prompt.submit"), [])
