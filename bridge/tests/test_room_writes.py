"""Room writes tolerate a cold owner connection, never a replay of a possibly accepted mutation."""
import sys
import types
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import omher_bridge as ob  # noqa: E402


class RoomWrites(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.bridge = ob.Bridge(token="test")
        self.conn = types.SimpleNamespace(bot={"path": Path("/synthetic/rooms"), "name": "local"})
        self.bridge._conn = AsyncMock(return_value=self.conn)
        self.room = {"bot": "local", "room_id": "alpha"}
        self.addAsyncCleanup(self.bridge.close)

    def owner(self, invoke, *, cold=False):
        self.opens = 0

        @asynccontextmanager
        async def connect(*args, **kwargs):
            self.opens += 1
            if cold and self.opens == 1:
                raise ConnectionError("owner handshake failed")
            yield types.SimpleNamespace(rpc=invoke)

        module = types.ModuleType("tui_gateway.owner_forward")
        module.discover_owner = lambda root: "synthetic"
        module.connect_owner = connect
        return patch.dict(sys.modules, {"tui_gateway.owner_forward": module})

    async def test_reply_lost_after_application_is_not_an_invitation_to_continue_twice(self):
        rpc = AsyncMock(side_effect=[ConnectionError("lost reply"), {"continued": True}])
        with self.owner(rpc):
            code = None
            try:
                await self.bridge.op_rooms_continue({**self.room, "discussion_event_id": "event"})
            except ob.BridgeError as err:
                code = err.code
        self.assertEqual(rpc.await_count, 1)
        self.assertEqual(code, "room_unconfirmed")
        self.assertEqual(self.bridge._group_owner_clients, {})

    async def test_connection_retry_before_dispatch_and_read_retry_are_both_safe(self):
        rpc = AsyncMock(side_effect=[{"accepted": True}, ConnectionError("lost read"), {"rooms": []}])
        with self.owner(rpc, cold=True):
            self.assertTrue((await self.bridge.op_rooms_send({**self.room, "text": "한 번"}))["accepted"])
            self.assertEqual(await self.bridge._call_group_rpc(self.conn, "groups.list"), {"rooms": []})
        self.assertEqual([r.args[0] for r in rpc.await_args_list], ["groups.send", "groups.list", "groups.list"])
        self.assertEqual(self.opens, 3)

    async def test_no_invented_acknowledgements(self):
        ops = {"send": {"text": "body"}, "continue": {"discussion_event_id": "x"},
               "approve": {"member_id": "m", "task_id": "t", "request_id": "r", "choice": "once",
                           "execution_generation": 1}, "stop": {}, "disband": {}, "rename": {"name": "R"},
               "context": {"notes": "one"}, "retry": {"task_id": "t"}, "discard": {"task_id": "t"},
               "create": {"name": "n", "members": ["a", "b"]},
               "attach_upload": {"name": "test", "data_base64": "QQ=="}}
        for op, params in ops.items():
            for reply in (None, {}, {"accepted": "false", "room": {"name": "R"}, "continued": False}):
                with self.subTest(op=op, reply=reply):
                    self.bridge._call_group_rpc = AsyncMock(return_value=reply)
                    with self.assertRaises(ob.BridgeError):
                        await getattr(self.bridge, "op_rooms_" + op)({**self.room, **params})
                    self.bridge._call_group_rpc.assert_awaited_once()

    async def test_keep_full_input_or_reject_before_contacting_the_gateway(self):
        self.bridge._call_group_rpc = AsyncMock(return_value={"accepted": True})
        att = {"attachment_id": "a", "name": "f", "mime": "text/plain", "size_bytes": 4}
        for params in ({"attachments": [{**att, "attachment_id": str(i)} for i in range(9)]},
                       {"attachments": [att, {**att, "attachment_id": "b", "size_bytes": 24_999_997}]},
                       {"attachments": [att, None]}, {"attachments": [{**att, "size_bytes": -1}]},
                       {"attachments": [{**att, "size_bytes": True}]}, {"attachments": "oops"},
                       {"attachments": [{**att, "attachment_id": "  "}]}, {"thread_id": "t" * 65}):
            with self.subTest(params=params), self.assertRaises(ob.BridgeError):
                await self.bridge.op_rooms_send({**self.room, "text": "keep", **params})
        for params in ({"notes": "가" * 1366}, {"purpose": "x" * 501}):
            with self.subTest(params=params), self.assertRaises(ob.BridgeError):
                await self.bridge.op_rooms_context({**self.room, **params})
        for params in ({"name": "a" * 201}, {"mime": "x" * 121}, {"mime": 1}):
            with self.subTest(params=params), self.assertRaises(ob.BridgeError):
                await self.bridge.op_rooms_attach_upload({**self.room, "name": "ok", "data_base64": "QQ==", **params})
        self.bridge._conn.assert_not_awaited()

    async def test_exact_utf8_bound_and_committed_fields(self):
        notes = "가" * 1365 + "!"
        context = {"notes": notes, "purpose": "a" * 500, "routing": "everyone", "lead_member_id": ""}
        self.bridge._call_group_rpc = AsyncMock(return_value={"payload": context})
        self.assertEqual(await self.bridge.op_rooms_context({**self.room, **context}), context)
        call = self.bridge._call_group_rpc.await_args.kwargs
        self.assertEqual(len(call["notes"].encode("utf-8")), 4096)
        self.assertEqual(call["purpose"], context["purpose"])

    async def test_unrelated_or_incomplete_room_data_never_proves_create_or_state(self):
        for changed in ({"name": "other"}, {"members": []}, {"room_id": "wrong"}):
            async def create(conn, method, **sent):
                return {"room": {**sent, **changed}}

            self.bridge._call_group_rpc = create
            with self.subTest(changed=changed), self.assertRaisesRegex(ob.BridgeError, "Check the room"):
                await self.bridge.op_rooms_create({**self.room, "name": "team", "members": ["a", "b"]})
        for result in ({}, {"room": {"room_id": "other"}}):
            self.bridge._call_group_rpc = AsyncMock(return_value=result)
            with self.assertRaises(ob.BridgeError):
                await self.bridge.op_rooms_state(self.room)
