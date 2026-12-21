"""Delete bot (BOUNDARY rule 76): one fixed `hermes -p default profile delete -y <name>` through the shared Hermes
runner, only for the exact name the person typed, the bot from the bridge's own list; refused for `default`, a name
Hermes keeps, an unknown bot, a bot whose own gateway runs, a bot omher runs a turn for and a bot on another computer.
Every test uses a temp Hermes home and a fake runner: no real profile, no real `hermes`."""
from __future__ import annotations

import asyncio
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import omher_bridge as ob  # noqa: E402


def write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


class Argv(unittest.TestCase):
    def test_the_one_argv_names_the_main_profile_and_the_bot_as_one_element(self):
        self.assertEqual(ob.profile_delete_argv("/h/hermes", "ops-bot"),
                         ["/h/hermes", "-p", "default", "profile", "delete", "-y", "ops-bot"])

    def test_a_name_that_reads_as_a_flag_or_breaks_hermes_rule_is_refused(self):
        for name in ("-y", "--", "--yes", "-p", "default", "hermes", "test", "Ops", "a b", "../x", "x;y", "", None, 3, "a" * 65,
                     "far:ops-bot"):
            with self.assertRaises(ValueError, msg=repr(name)):
                ob.profile_delete_argv("/h/hermes", name)

    def test_the_shared_runner_runs_it_with_a_60_second_stop(self):
        seen: dict = {}

        def fake(argv, home, timeout):
            seen.update(argv=argv, home=home, timeout=timeout)
            return 0, "ok"

        with mock.patch.object(ob, "_run_hermes_argv", fake):
            ob.run_hermes_profile_delete("/h/hermes", "ops-bot", Path("/home/h"), ob.PROFILE_DELETE_TIMEOUT)
        self.assertEqual(seen, {"argv": ["/h/hermes", "-p", "default", "profile", "delete", "-y", "ops-bot"],
                                "home": Path("/home/h"), "timeout": 60.0})

    def test_the_purge_argv_is_hermes_own_settle_command_with_the_same_name_check(self):
        self.assertEqual(ob.purge_identity_argv("/h/hermes", "ops-bot"),
                         ["/h/hermes", "-p", "default", "profile", "purge-identity", "ops-bot"])
        for name in ("-y", "--", "--yes", "default", "hermes", "Ops", "a b", "../x", "", None, "far:ops-bot"):
            with self.assertRaises(ValueError, msg=repr(name)):
                ob.purge_identity_argv("/h/hermes", name)


class Delete(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name) / "hermes"
        write(self.home / "config.yaml", "model: x\n")
        write(self.home / "profiles" / "ops-bot" / "config.yaml", "model: x\n")
        write(self.home / "profiles" / "ops-bot" / "profile.yaml", "description: Watches deploys\n")
        self.bridge = ob.Bridge(token="t", hermes_home=self.home)
        self.runs: list[tuple] = []
        self.purges: list[tuple] = []
        self.effect = self.gone
        self.purge_effect = lambda name: (0, f"✓ Session/routing identity purged: {name}\n")
        self.events: list[tuple] = []

        def fake(hermes, name, home, timeout):
            self.runs.append((hermes, name, Path(home), timeout))
            return self.effect(name)

        def fake_purge(hermes, name, home, timeout):
            self.purges.append((hermes, name, Path(home), timeout))
            return self.purge_effect(name)

        async def emit(event, bot, **kw):
            self.events.append((event, bot))

        self.bridge.emit = emit
        self._patches = [mock.patch.object(ob, "run_hermes_profile_delete", fake),
                         mock.patch.object(ob, "run_hermes_purge_identity", fake_purge),
                         mock.patch.object(ob, "hermes_path", lambda *a, **k: "/stub/hermes"),
                         mock.patch.object(ob, "_hermes_gateway_pid", lambda home: None)]
        for p in self._patches:
            p.start()

    def tearDown(self) -> None:
        for p in reversed(self._patches):
            p.stop()
        self._tmp.cleanup()

    def gone(self, name: str):
        shutil.rmtree(self.home / "profiles" / name)
        return 0, f"✓ Removed {self.home / 'profiles' / name}\n\nProfile '{name}' deleted.\n"

    def op(self, **p):
        return asyncio.run(self.bridge.op_bots_delete(p))

    def refused(self, code: str, **p) -> str:
        with self.assertRaises(ob.BridgeError) as cm:
            self.op(**p)
        self.assertEqual(cm.exception.code, code, cm.exception.message)
        return cm.exception.message

    def test_delete_runs_the_one_argv_and_reads_the_folder_back(self):
        self.assertEqual(self.op(bot="ops-bot", confirm="ops-bot"), {"outcome": "ok", "bot": "ops-bot"})
        self.assertEqual(self.runs, [("/stub/hermes", "ops-bot", self.home, ob.PROFILE_DELETE_TIMEOUT)])
        self.assertEqual(self.purges, [])  # nothing pending: no settle run
        self.assertNotIn("ops-bot", [b["name"] for b in ob.discover_bots(self.home)])
        self.assertEqual(self.events, [("bots.update", "ops-bot")])

    def pending(self, code: int):
        def effect(name: str):
            shutil.rmtree(self.home / "profiles" / name)
            return code, (f"\nProfile '{name}' deleted.\nError: Profile '{name}' was deleted, but its session/routing"
                          f" identity settlement is still pending — run: hermes profile purge-identity {name}\n")
        return effect

    def test_a_delete_hermes_left_pending_is_settled_with_its_own_purge_identity(self):
        # Hermes exits 1 (this host's Hermes) or 0 (the version the monorepo port measured): either way it names the
        # one command, which runs once, and its own answer makes the delete done
        for code in (1, 0):
            self.restore_bot()
            self.effect = self.pending(code)
            self.assertEqual(self.op(bot="ops-bot", confirm="ops-bot"), {"outcome": "ok", "bot": "ops-bot"}, code)
            self.assertEqual(self.purges, [("/stub/hermes", "ops-bot", self.home, ob.PROFILE_DELETE_TIMEOUT)])
            self.assertEqual(self.events, [("bots.update", "ops-bot")])

    def restore_bot(self) -> None:
        write(self.home / "profiles" / "ops-bot" / "config.yaml", "model: x\n")
        self.runs.clear()
        self.purges.clear()
        self.events.clear()

    def test_a_refused_settle_shows_hermes_own_words_and_stops_no_gateway(self):
        # a live gateway keeps the identity: Hermes says to restart or stop it; omher shows that and stops nothing
        self.effect = self.pending(1)
        self.purge_effect = lambda name: (1, "Error: session identity was not purged. Restart or stop the gateway, then"
                                             f" run:\n    hermes profile purge-identity {name}\n")
        r = self.op(bot="ops-bot", confirm="ops-bot")
        self.assertEqual((r["outcome"], r["reason"], r["code"]), ("failed", "hermes", 1))
        self.assertIn("Restart or stop the gateway", r["line"])
        self.assertEqual(len(self.runs), 1)
        self.assertEqual(len(self.purges), 1)
        self.assertEqual(self.events, [])
        self.restore_bot()
        self.effect = self.pending(1)
        self.purge_effect = lambda name: (None, "")
        self.assertEqual(self.op(bot="ops-bot", confirm="ops-bot")["reason"], "stopped")

    def test_no_settle_run_unless_hermes_named_it_for_this_bot_and_the_folder_is_gone(self):
        def said(text, remove=True, code=1):
            def effect(name):
                if remove:
                    shutil.rmtree(self.home / "profiles" / name)
                return code, text.format(name=name)
            return effect
        cases = (
            said("Profile '{name}' deleted.\nrun: hermes profile purge-identity other-bot\n"),  # another bot named
            said("Profile '{name}' deleted.\nrun: hermes profile purge-identity {name}x\n"),     # a longer name
            said("run: hermes profile purge-identity {name}\n"),                                # no delete line
            said("Profile '{name}' deleted.\nrun: hermes profile purge-identity {name}\n", remove=False),  # folder left
        )
        for effect in cases:
            self.restore_bot()
            self.effect = effect
            self.assertEqual(self.op(bot="ops-bot", confirm="ops-bot")["outcome"], "failed")
            self.assertEqual(self.purges, [])

    def test_the_typed_name_must_be_the_profile_id_exactly(self):
        for typed in (None, "", "Ops-bot", " ops-bot", "ops-bot ", "оps-bot", "ops‐bot", 7):
            self.refused("bad_request", bot="ops-bot", confirm=typed)
        self.assertEqual(self.runs, [])

    def test_default_a_kept_name_an_unknown_bot_and_flag_names_run_nothing(self):
        self.assertIn("main profile", self.refused("bad_request", bot="default", confirm="default"))
        self.refused("unknown_bot", bot="nope", confirm="nope")
        for name in ("-y", "--", "--yes", "", None, "a b"):
            self.refused("bad_request", bot=name, confirm=name)
        self.assertEqual(self.runs, [])

    def test_a_bot_whose_own_gateway_runs_is_refused(self):
        with mock.patch.object(ob, "_hermes_gateway_pid", lambda home: 4242 if Path(home).name == "ops-bot" else None):
            msg = self.refused("gateway_running", bot="ops-bot", confirm="ops-bot")
        self.assertIn("hermes -p ops-bot gateway stop", msg)
        self.assertEqual(self.runs, [])
        self.assertTrue((self.home / "profiles" / "ops-bot").is_dir())

    def test_a_bot_omher_runs_a_turn_for_is_refused(self):
        conn = ob.Conn(ob.discover_bots(self.home)[1])
        conn.in_turn = True
        self.bridge.conns["ops-bot"] = conn
        self.refused("busy", bot="ops-bot", confirm="ops-bot")
        self.assertEqual(self.runs, [])

    def test_a_bot_on_another_computer_is_refused_before_anything(self):
        self.bridge.peers["far"] = ob.PeerLink("far", "Far", "h", "ws://127.0.0.1:1/x")
        with self.assertRaises(ob.BridgeError) as cm:
            asyncio.run(self.bridge._peer_op({"op": "bots.delete", "bot": "far:ops-bot", "confirm": "ops-bot"}))
        self.assertEqual(cm.exception.code, "remote_bot")
        self.assertIn("on the computer it runs on", cm.exception.message)
        self.assertNotIn("bots.delete", ob.PEER_FORWARD)
        self.assertEqual(self.runs, [])

    def test_a_failed_or_stopped_delete_shows_hermes_own_words_and_keeps_the_bot_listed(self):
        self.effect = lambda name: (1, "Error: a running gateway still owns this profile; retry the delete once it settles\n")
        r = self.op(bot="ops-bot", confirm="ops-bot")
        self.assertEqual((r["outcome"], r["reason"]), ("failed", "hermes"))
        self.assertIn("still owns this profile", r["line"])
        self.effect = lambda name: (None, "")
        self.assertEqual(self.op(bot="ops-bot", confirm="ops-bot")["reason"], "stopped")
        # exit 0 without Hermes' own last line, or the folder still there: not counted as deleted
        self.effect = lambda name: (0, "")
        self.assertEqual(self.op(bot="ops-bot", confirm="ops-bot")["outcome"], "failed")
        self.assertIn("ops-bot", [b["name"] for b in ob.discover_bots(self.home)])
        self.assertEqual(self.events, [])

    def test_no_hermes_runs_nothing(self):
        with mock.patch.object(ob, "hermes_path", lambda *a, **k: None):
            self.assertEqual(self.op(bot="ops-bot", confirm="ops-bot")["reason"], "no_hermes")
        self.assertEqual(self.runs, [])


class PendingThroughAStubHermes(unittest.TestCase):
    """The real runner (`_run_hermes_argv`) with a stub `hermes` that answers as this host's Hermes does when its delete
    leaves the identity pending (exit 1, `Profile '<name>' deleted.`, then the error naming purge-identity)."""

    STUB = """#!/bin/sh
echo "$*" >> "$HERMES_HOME/argv.log"
for last; do :; done
case "$*" in
  *"profile delete -y"*)
    rm -rf "$HERMES_HOME/profiles/$last"; echo; echo "Profile '$last' deleted."
    echo "Error: Profile '$last' was deleted, but its session/routing identity settlement is still pending — run: hermes profile purge-identity $last"
    exit 1 ;;
  *"profile purge-identity"*)
    [ -f "$HERMES_HOME/live-gateway" ] && { echo "Error: session identity was not purged. Restart or stop the gateway, then run:"; echo "    hermes profile purge-identity $last"; exit 1; }
    echo "✓ Session/routing identity purged: $last"; exit 0 ;;
esac
exit 2
"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.home = root / "hermes"
        write(self.home / "config.yaml", "model: x\n")
        write(self.home / "profiles" / "ops-bot" / "config.yaml", "model: x\n")
        stub = write(root / "bin" / "hermes", self.STUB)
        stub.chmod(0o755)
        self.bridge = ob.Bridge(token="t", hermes_home=self.home)

        async def emit(event, bot, **kw):
            return None

        self.bridge.emit = emit
        self._patches = [mock.patch.object(ob, "hermes_path", lambda *a, **k: str(stub)),
                         mock.patch.object(ob, "_hermes_gateway_pid", lambda home: None)]
        for p in self._patches:
            p.start()

    def tearDown(self) -> None:
        for p in reversed(self._patches):
            p.stop()
        self._tmp.cleanup()

    def argv(self) -> list[str]:
        return (self.home / "argv.log").read_text(encoding="utf-8").splitlines()

    @unittest.skipIf(os.name == "nt", "a POSIX shell stub")
    def test_the_pending_delete_runs_the_settle_once_and_is_done(self):
        r = asyncio.run(self.bridge.op_bots_delete({"bot": "ops-bot", "confirm": "ops-bot"}))
        self.assertEqual(r, {"outcome": "ok", "bot": "ops-bot"})
        self.assertEqual(self.argv(), ["-p default profile delete -y ops-bot", "-p default profile purge-identity ops-bot"])

    @unittest.skipIf(os.name == "nt", "a POSIX shell stub")
    def test_a_live_gateway_is_left_running_and_hermes_words_shown(self):
        write(self.home / "live-gateway", "")
        r = asyncio.run(self.bridge.op_bots_delete({"bot": "ops-bot", "confirm": "ops-bot"}))
        self.assertEqual((r["outcome"], r["code"]), ("failed", 1))
        self.assertIn("Restart or stop the gateway", r["line"])
        # the delete and the one settle: never a `gateway stop`
        self.assertEqual(self.argv(), ["-p default profile delete -y ops-bot", "-p default profile purge-identity ops-bot"])


class Info(unittest.TestCase):
    def test_bots_info_carries_the_role_line_and_every_session(self):
        import sqlite3
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "hermes"
            write(home / "config.yaml", "model: x\n")
            d = home / "profiles" / "ops-bot"
            write(d / "config.yaml", "model: x\n")
            write(d / "profile.yaml", "description: Watches deploys\n")
            con = sqlite3.connect(d / "state.db")
            con.execute("CREATE TABLE sessions (id TEXT, source TEXT, started_at REAL, last_activity_at REAL)")
            con.executemany("INSERT INTO sessions VALUES (?, ?, ?, ?)",
                            [("a", "slack", 1.0, 2.0), ("b", "tui", 1.0, 2.0), ("c", "subagent", 1.0, 2.0)])
            con.commit()
            con.close()
            r = asyncio.run(ob.Bridge(token="t", hermes_home=home).op_bots_info({"bot": "ops-bot"}))
        self.assertEqual(r["description"], "Watches deploys")
        self.assertEqual(r["sessions"], 3)
        self.assertEqual(r["places"], {"slack": 1})


if __name__ == "__main__":
    unittest.main()
