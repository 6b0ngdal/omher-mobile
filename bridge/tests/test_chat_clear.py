"""chat.clear (rule 88): a bot's main chat cleared through Hermes' own fenced `session.mutate` reset."""

from __future__ import annotations

import asyncio
from pathlib import Path
import sys
import unittest

BRIDGE_DIR = Path(__file__).resolve().parents[1]
if str(BRIDGE_DIR) not in sys.path:
    sys.path.insert(0, str(BRIDGE_DIR))

import omher_bridge as ob


class _FakeConn(ob.Conn):
    def __init__(self, in_turn: bool = False) -> None:
        super().__init__({"name": "default", "path": Path(".")})
        self.main_id = "sess-main-1"
        self.history_id = "original"
        self.in_turn = in_turn
        self.hint_sig = ("sess-main-1", "threads")


class ChatClearTests(unittest.TestCase):
    def _bridge(self, conn: _FakeConn) -> tuple[ob.Bridge, list[tuple[str, dict]]]:
        bridge = ob.Bridge(token="test")
        calls: list[tuple[str, dict]] = []

        async def _conn(_bot):
            return conn

        async def _target(_c, p):
            if p.get("session") is not None:
                raise AssertionError("a folder chat or thread is never resolved for chat.clear")
            return "sess-main-1", None

        async def _call(_c, method, **kwargs):
            calls.append((method, kwargs))
            return {"session.resume": {"revision": 13, "execution_generation": 14}}.get(method, {"operation": "reset"})

        bridge._conn = _conn  # type: ignore[method-assign]
        bridge._target = _target  # type: ignore[method-assign]
        bridge._call = _call  # type: ignore[method-assign]
        return bridge, calls

    def test_the_main_chat_is_reset_through_fenced_session_mutate(self) -> None:
        conn = _FakeConn()
        bridge, calls = self._bridge(conn)
        self.assertEqual(asyncio.run(bridge.op_chat_clear({"bot": "default"})), {})
        self.assertEqual([c[0] for c in calls], ["session.resume", "session.mutate"])
        kw = calls[1][1]
        self.assertEqual(kw["session_id"], "sess-main-1")
        self.assertEqual(kw["operation"], "reset")
        self.assertEqual(kw["payload"], {})
        self.assertEqual((kw["expected_revision"], kw["expected_generation"]), (13, 14))
        self.assertIsNone(conn.hint_sig)
        self.assertTrue(conn.history_id)
        self.assertNotEqual(conn.history_id, "original")

    def test_a_thread_or_folder_chat_is_refused(self) -> None:
        bridge, calls = self._bridge(_FakeConn())
        with self.assertRaises(ob.BridgeError) as e:
            asyncio.run(bridge.op_chat_clear({"bot": "default", "session": "thread-1"}))
        self.assertEqual(e.exception.code, "bad_request")
        self.assertEqual(calls, [])

    def test_a_running_turn_is_refused_before_anything_is_sent(self) -> None:
        conn = _FakeConn(in_turn=True)
        bridge, calls = self._bridge(conn)
        with self.assertRaises(ob.BridgeError) as e:
            asyncio.run(bridge.op_chat_clear({"bot": "default"}))
        self.assertEqual(e.exception.code, "busy")
        self.assertEqual(conn.history_id, "original")
        self.assertEqual(calls, [])

    def test_another_reset_cannot_begin_while_the_first_is_pending(self) -> None:
        conn = _FakeConn()
        conn.history_id = None
        bridge, calls = self._bridge(conn)
        with self.assertRaises(ob.BridgeError) as e:
            asyncio.run(bridge.op_chat_clear({"bot": "default"}))
        self.assertEqual(e.exception.code, "changed")
        self.assertEqual(calls, [])
        self.assertIsNone(conn.history_id)

    def test_it_is_an_op_and_reaches_a_peers_bot(self) -> None:
        self.assertIn("chat.clear", ob.Bridge(token="test").ops)
        self.assertIn("chat.clear", ob.PEER_FORWARD)
        self.assertNotIn("chat.clear", ob.PEER_SESSION_OPS)


if __name__ == "__main__":
    unittest.main()
