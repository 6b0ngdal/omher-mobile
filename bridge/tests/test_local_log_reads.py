"""BOUNDARY rules 16, 17 and 91. Only regular files can supply local usage or a CLI conversation."""

import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import omher_bridge as ob  # noqa: E402


def row(**fields):
    return json.dumps(fields).encode() + b"\n"


class LocalLogReads(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.projects = self.home / "claude" / "projects"
        self.path = self.projects / "-demo" / "sample.jsonl"
        self.path.parent.mkdir(parents=True)
        self.homes = {"claude": self.projects.parent, "codex": self.home / "codex"}
        self.cli = ob.CliRuns(self.homes)
        self.nodes = ob.NodeSessions(homes=self.homes)

    def test_only_regular_usage_logs_can_take_a_slot(self):
        log = self.path
        log.write_bytes(b"first\nsecond\n")
        folder, link = log.parent / "dir.jsonl", log.parent / "link.jsonl"
        folder.mkdir()
        link.symlink_to(log)
        self.assertEqual(ob._newest([folder, link, log], 1), [(log.stat().st_mtime, log)])
        self.assertEqual(ob._tail_lines(link, "second"), [])
        with mock.patch.object(os, "O_NOFOLLOW", 0, create=True):
            self.assertEqual(ob._tail_lines_nofollow(link, "second"), [])

    @unittest.skipUnless(hasattr(os, "mkfifo") and hasattr(signal, "setitimer"), "POSIX FIFO")
    def test_no_writer_is_needed_to_reject_a_fifo(self):
        def blocked(*_):
            self.fail("waiting for a FIFO writer")

        os.mkfifo(self.path)
        previous = signal.signal(signal.SIGALRM, blocked)
        try:
            signal.setitimer(signal.ITIMER_REAL, 2)
            self.assertEqual(ob._tail_lines(self.path, "x"), [])
            self.assertEqual(ob._tail_lines_nofollow(self.path, "x"), [])
            self.assertIsNone(self.cli._titles.read(self.path))
            self.assertIsNone(self.cli._codex_meta(self.path))
            self.assertEqual(ob._claude_sub_tail(self.path), {})
            self.assertEqual(self.nodes._claude_head(self.path), ("", None))
            with self.assertRaises(OSError):
                self.nodes._claude_parse(self.path)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, previous)

    def test_usage_and_incremental_reads_end_at_the_open_file_size(self):
        first = row(type="assistant", message={"content": "first"})
        second = row(type="assistant", message={"content": "second"})
        self.path.write_bytes(first)
        initial = self.path.stat()
        with self.path.open("ab") as f:
            f.write(second)
        feed = ob._LineFeed(list, list.append)
        with mock.patch.object(os, "fstat", return_value=initial):
            self.assertEqual(ob._tail_lines(self.path, "content"), [first.decode().strip()])
            self.assertEqual(ob._claude_sub_tail(self.path)["text"], "first")
            self.assertEqual(feed.read(self.path), [first])
            self.assertEqual(len(self.nodes._claude_parse(self.path)[0]), 1)
        self.assertEqual(feed.read(self.path), [first, second])
        self.assertEqual(ob._claude_sub_tail(self.path)["text"], "second")

    def test_one_large_record_does_not_hide_later_lines_or_become_two_events(self):
        first = row(type="user", message={"content": "initial"})
        reply = row(type="assistant", message={"content": "latest"})
        self.path.write_bytes(first + b" " * (ob.NS_GENERIC_FILE_MAX + 1) + reply + reply[:-1])
        feed = ob._LineFeed(list, list.append)
        self.assertEqual(len(feed.read(self.path)), 1)
        with self.path.open("ab") as f:
            f.write(b"\n")
        self.assertEqual(feed.read(self.path), [first, reply])
        session = self.nodes.claude_read(self.path, "claude:-demo/sample")
        self.assertEqual([it["text"] for it in session["items"]], ["initial", "latest"])

    def test_large_history_still_includes_the_start_and_latest_complete_messages(self):
        first = row(type="user", message={"content": "start"})
        end = row(type="assistant", message={"content": "end"})
        block = row(type="progress", data="x" * 65536)
        self.path.write_bytes(first + block * 80 + end)
        self.assertEqual(self.nodes._claude_head(self.path)[0], "start")
        chat = self.nodes.claude_read(self.path, "claude:-demo/sample")
        self.assertEqual((chat["prompt"], chat["answer"]), ("start", "end"))

    def test_oversized_metadata_cannot_supply_a_thread_or_a_child_reference(self):
        self.path.write_bytes(row(type="assistant", message={"content": [
            {"type": "tool_use", "name": "Agent", "id": "tool", "input": {}},
        ]}))
        folder = self.path.with_suffix("") / "subagents"
        folder.mkdir(parents=True)
        meta = folder / "agent-one.meta.json"
        oversized = b" " * (ob.NS_GENERIC_FILE_MAX + 1)
        meta.write_bytes(oversized + row(toolUseId="tool"))
        self.assertEqual(self.cli._claude_subagents(folder), {})
        self.assertEqual(self.nodes.claude_read(self.path, "claude:-demo/sample")["children"], [])
        meta.write_bytes(row(toolUseId="tool"))
        self.assertIn("one", self.cli._claude_subagents(folder))
        self.assertEqual(len(self.nodes.claude_read(self.path, "claude:-demo/sample")["children"]), 1)
        rollout = self.homes["codex"] / "sessions" / "rollout-one.jsonl"
        rollout.parent.mkdir(parents=True)
        rollout.write_bytes(oversized + row(type="session_meta", payload={"id": "one"}))
        self.assertIsNone(self.cli._codex_meta(rollout))
        self.assertEqual(self.nodes._codex_meta(rollout), {})

    def test_linked_project_and_subagent_ancestors_are_never_read(self):
        external = self.home / "outside"
        external.mkdir()
        sid = "11111111-2222-4333-8444-555555555555"
        (external / f"{sid}.jsonl").write_bytes(
            row(type="ai-title", aiTitle="unexpected", rate_limit_info={"status": "rejected"}))
        (self.projects / "-other").symlink_to(external, target_is_directory=True)
        self.assertEqual(self.cli.title("claude", sid, "/other"), "")
        self.assertIsNone(ob._claude_limit_hit(self.projects))
        (external / "subagents").mkdir()
        (external / "subagents" / "agent-one.meta.json").write_bytes(row(toolUseId="tool"))
        self.path.with_suffix("").symlink_to(external, target_is_directory=True)
        self.path.write_bytes(row(type="assistant", message={"content": [
            {"type": "tool_use", "name": "Agent", "id": "tool", "input": {}},
        ]}))
        self.assertEqual(self.cli._claude_subagents(self.path.with_suffix("") / "subagents"), {})
        self.assertEqual(self.nodes.claude_read(self.path, "claude:-demo/sample")["children"], [])

    def test_configured_home_can_be_reached_through_a_link(self):
        self.path.write_bytes(row(type="user", message={"content": "start"}))
        linked = self.home / "chosen"
        linked.symlink_to(self.projects.parent, target_is_directory=True)
        ns = ob.NodeSessions(homes={"claude": linked})
        got = ns.read(None, None, None, None, "claude:-demo/sample")
        self.assertEqual(got["session"]["prompt"], "start")

    def test_usage_record_must_be_a_real_file(self):
        root = ob.omher_usage_root(self.home)
        root.mkdir(parents=True)
        record = root / "default.json"
        target = self.home / "record"
        target.write_bytes(row(at=10, windows={"five_hour": {"used_percent": 45}}))
        record.symlink_to(target)
        self.assertIsNone(ob._claude_record(self.home, "default"))

    def test_equal_size_and_timestamp_do_not_reuse_an_old_conversation_or_thread(self):
        def replace(path, contents):
            st = path.stat()
            replacement = path.with_suffix(".new")
            replacement.write_bytes(contents)
            os.utime(replacement, ns=(st.st_atime_ns, st.st_mtime_ns))
            replacement.replace(path)

        self.path.write_bytes(row(type="user", message={"content": "first"}))
        ref = "claude:-demo/sample"
        self.assertEqual(self.nodes.claude_read(self.path, ref)["prompt"], "first")
        replace(self.path, row(type="user", message={"content": "later"}))
        self.assertEqual(self.nodes.claude_read(self.path, ref)["prompt"], "later")
        rollout = self.homes["codex"] / "sessions" / "rollout-one.jsonl"
        rollout.parent.mkdir(parents=True)
        rollout.write_bytes(row(type="session_meta", payload={"id": "one"}))
        self.assertEqual(self.cli._codex_meta(rollout)["id"], "one")
        replace(rollout, row(type="session_meta", payload={"id": "two"}))
        self.assertEqual(self.cli._codex_meta(rollout)["id"], "two")

    @unittest.skipUnless(getattr(os, "O_NOFOLLOW", 0) and os.open in os.supports_dir_fd, "POSIX directory FDs")
    def test_a_directory_replaced_after_selection_cannot_redirect_the_read(self):
        self.path.write_bytes(row(type="user", message={"content": "selected"}))
        other = self.home / "other"
        other.mkdir()
        (other / self.path.name).write_bytes(row(type="user", message={"content": "different"}))
        opener = ob._open_fixed

        def replace_and_open(root, parts):
            self.path.parent.rename(self.projects / "previous")
            self.path.parent.symlink_to(other, target_is_directory=True)
            return opener(root, parts)

        with mock.patch.object(ob, "_open_fixed", side_effect=replace_and_open):
            with self.assertRaises(ob.BridgeError) as caught:
                self.nodes.claude_read(self.path, "claude:-demo/sample")
        self.assertEqual(caught.exception.code, "not_found")

    def test_a_non_regular_descriptor_is_closed_without_reading_it(self):
        self.path.write_bytes(b"selected\n")
        reader, writer = os.pipe()
        os.close(writer)
        try:
            with mock.patch.object(os, "open", return_value=reader), \
                    mock.patch.object(os, "fdopen", side_effect=AssertionError("wrapped non-regular descriptor")):
                self.assertEqual(ob._tail_lines(self.path, "selected"), [])
            with self.assertRaises(OSError):
                os.fstat(reader)
        finally:
            try:
                os.close(reader)
            except OSError:
                pass

    def test_oversized_first_prompt_is_not_replaced_by_a_later_one(self):
        self.path.write_bytes(b" " * (ob.NS_GENERIC_FILE_MAX + 1)
                              + row(type="user", message={"content": "initial"})
                              + row(type="user", message={"content": "later"}))
        self.assertEqual(self.nodes._claude_head(self.path), ("", None))
        self.assertEqual(self.nodes.claude_read(self.path, "claude:-demo/sample")["prompt"], "later")

    def test_long_chats_keep_the_original_identity_and_visible_tool_results(self):
        first = row(type="user", cwd="/demo", message={"content": "first"})
        with self.path.open("wb") as file:
            file.write(first)
            for n in range(ob.NS_ITEMS + 10):
                file.write(row(type="assistant", message={"content": [
                    {"type": "tool_use", "name": "Read", "id": str(n), "input": {}},
                ]}))
            file.write(row(type="user", message={"content": [
                {"type": "tool_result", "tool_use_id": "10", "content": "earliest visible"},
                {"type": "tool_result", "tool_use_id": str(ob.NS_ITEMS + 9), "content": "latest"},
            ]}))
        items, info = self.nodes._claude_items(self.path)
        self.assertEqual((len(items), info["cwd"]), (ob.NS_ITEMS, "/demo"))
        chat = self.nodes.claude_read(self.path, "claude:-demo/sample")
        self.assertEqual(len(chat["steps"]), ob.NS_ITEMS)
        self.assertEqual(chat["steps"][0]["result"], "earliest visible")
        self.assertEqual(chat["steps"][-1]["result"], "latest")
