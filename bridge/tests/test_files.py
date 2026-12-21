"""Tests for Wave 2 workspace file explorer, chunked reader, and server-gated quick-edit (BOUNDARY rule 94)."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import multiprocessing
import os
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import omher_bridge as ob  # noqa: E402


def _edit(work, home, meta, content, ready, staging, results):
    sync = os.fsync

    def stage(fd):
        sync(fd)
        if stat.S_ISREG(os.fstat(fd).st_mode):
            try:
                staging.wait(0.5)
            except threading.BrokenBarrierError:
                pass

    with mock.patch.object(os, "fsync", stage):
        ready.wait(10)
        try:
            ob.files_write_text(work, "README.md", content, meta["sha256"], meta["mtime_ns"], home)
        except ob.BridgeError as err:
            results.put(err.code)
        else:
            results.put(content)


class WorkspaceFilesTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.hermes = self.base / "hermes"
        self.omher = self.base / "omher"
        self.work = self.base / "repo"
        self.outside = self.base / "outside"
        for d in (self.hermes, self.omher, self.work, self.outside):
            d.mkdir(parents=True, exist_ok=True)
        (self.hermes / "config.yaml").write_text("model: test\n", encoding="utf-8")
        (self.work / "README.md").write_text("# Hello\nline2\n", encoding="utf-8")
        (self.work / "src").mkdir()
        (self.work / "src" / "main.py").write_text("print('hi')\n", encoding="utf-8")
        (self.work / ".env").write_text("SECRET=1\n", encoding="utf-8")
        (self.work / ".git").mkdir()
        (self.work / ".git" / "config").write_text("[core]\n", encoding="utf-8")
        (self.work / "id_rsa").write_text("PRIVATE\n", encoding="utf-8")
        (self.outside / "secret.txt").write_text("nope\n", encoding="utf-8")
        os.symlink(self.outside / "secret.txt", self.work / "escape.txt")
        os.symlink(self.outside, self.work / "escape_dir")
        # Write active-roots.json for live current PID
        active = {"pid": os.getpid(), "updated_at": 1700000000, "roots": [str(self.work)]}
        ar = self.omher / ob.ACTIVE_ROOTS_FILE
        ar.write_text(json.dumps(active), encoding="utf-8")
        os.chmod(ar, 0o600)
        self._prev_qe = os.environ.pop("OMHER_QUICK_EDIT", None)
        self.bridge = ob.Bridge(token="t", hermes_home=self.hermes, omher_home=self.omher)

    @unittest.skipUnless(ob.fcntl is not None, "POSIX file lease")
    def test_workspace_lease_expires_even_when_publisher_pid_is_alive(self):
        path = self.omher / ob.ACTIVE_ROOTS_FILE
        doc = {"pid": os.getpid(), "updated_at": 1700000000, "roots": [str(self.work)], "lease": "flock"}
        path.write_text(json.dumps(doc), encoding="utf-8")
        with path.open("rb") as publisher:
            ob.fcntl.flock(publisher, ob.fcntl.LOCK_EX | ob.fcntl.LOCK_NB)
            self.assertEqual(ob.read_active_roots(self.omher), [str(self.work)])
        self.assertEqual(ob.read_active_roots(self.omher), [])
        doc["lease"] = "unknown"
        path.write_text(json.dumps(doc), encoding="utf-8")
        self.assertEqual(ob.read_active_roots(self.omher), [])

    def tearDown(self) -> None:
        if self._prev_qe is not None:
            os.environ["OMHER_QUICK_EDIT"] = self._prev_qe
        else:
            os.environ.pop("OMHER_QUICK_EDIT", None)
        self._tmp.cleanup()

    def _run(self, coro):
        return asyncio.run(coro)

    def _read(self, path, **params):
        return self._run(self.bridge.op_files_read({"cwd": str(self.work), "path": path, **params}))

    def _save(self, path, meta, content="updated", **params):
        return self._run(self.bridge.op_files_write({
            "cwd": str(self.work), "path": path, "content": content,
            "expected_sha256": meta["sha256"], "expected_mtime_ns": meta["mtime_ns"], **params,
        }))

    def test_list_search_and_edit_use_the_exact_name(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        for path, sibling in ((" README.md", "README.md"), ("README.md ", "README.md"),
                              (r"src\main.py", "src/main.py"), (r"a\b/readme", "a/b/readme")):
            with self.subTest(path=path):
                chosen, other = self.work / path, self.work / sibling
                chosen.parent.mkdir(parents=True, exist_ok=True)
                other.parent.mkdir(parents=True, exist_ok=True)
                chosen.write_text("selected")
                other.write_text("leave this alone")
                tree = self._run(self.bridge.op_files_tree({
                    "cwd": str(self.work), "path": os.path.dirname(path),
                }))
                self.assertIn(path, [e["path"] for e in tree["entries"]])
                found = self._run(self.bridge.op_files_search({"cwd": str(self.work), "query": chosen.name}))
                self.assertIn(path, [e["path"] for e in found["entries"]])
                rd = self._read(path)
                self.assertEqual(self._save(path, rd)["path"], path)
                self.assertEqual(chosen.read_text(), "updated")
                self.assertEqual(other.read_text(), "leave this alone")

    def test_a_workspace_root_replaced_by_a_link_cannot_grant_access(self):
        original = self.work.with_name("previous")
        self.work.rename(original)
        self.work.symlink_to(self.outside, target_is_directory=True)
        for op, args in ((self.bridge.op_files_read, {"path": "secret.txt"}),
                         (self.bridge.op_files_tree, {}),
                         (self.bridge.op_files_search, {"query": "secret"})):
            with self.subTest(op=op.__name__), self.assertRaises(ob.BridgeError):
                self._run(op({"cwd": str(self.work), **args}))

    def test_listing_reports_incomplete_results_if_a_name_cannot_be_round_tripped(self):
        (self.work / "bad\nname").write_text("never open a different entry")
        for op, args in ((self.bridge.op_files_tree, {}), (self.bridge.op_files_search, {"query": ""})):
            with self.subTest(op=op.__name__):
                result = self._run(op({"cwd": str(self.work), **args}))
                self.assertTrue(result["truncated"])
                self.assertNotIn("bad\nname", [item["path"] for item in result["entries"]])

    def test_replacing_the_parent_during_staging_does_not_redirect_or_publish_the_edit(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        rd = self._read("src/main.py")
        previous = self.work / "old"
        self.outside.joinpath("main.py").write_text("outside")
        sync = os.fsync

        def intervene(fd):
            if not previous.exists():
                (self.work / "src").rename(previous)
                (self.work / "src").symlink_to(self.outside, target_is_directory=True)
            sync(fd)

        with mock.patch.object(os, "fsync", intervene), self.assertRaises(ob.BridgeError):
            self._save("src/main.py", rd)
        self.assertEqual((previous / "main.py").read_text(), rd["text"])
        self.assertEqual((self.outside / "main.py").read_text(), "outside")
        self.assertFalse(list(previous.glob(".omher-qe-*")))

    def test_a_short_or_changing_read_is_not_returned_as_a_complete_file(self):
        path = self.work / "README.md"
        read = os.read
        for params in ({}, {"offset": 0, "length": 2}):
            path.write_bytes(b"before")

            def mutate(fd, n):
                data = read(fd, n)
                if os.path.samestat(os.fstat(fd), path.stat()):
                    path.write_bytes(b"after")
                return data

            with self.subTest(params=params), mock.patch.object(os, "read", mutate):
                with self.assertRaises(ob.BridgeError) as err:
                    self._read(path.name, **params)
                self.assertEqual(err.exception.code, "changed")

    def test_binary_chunks_carry_a_version_that_changes_on_replacement(self):
        path = self.work / "image.png"
        path.write_bytes(b"abcdef")
        first = self._read(path.name)
        part = self._read(path.name, offset=2, length=2)
        self.assertTrue(first.get("version"))
        self.assertEqual(first["version"], part["version"])
        replacement = self.work / "replacement"
        replacement.write_bytes(b"abcdef")
        replacement.replace(path)
        self.assertNotEqual(first["version"], self._read(path.name, offset=4)["version"])

    def test_text_timestamp_survives_browser_rounding_but_not_a_one_ns_edit(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        stamp = 1_780_000_000_000_000_001
        os.utime(path, ns=(stamp, stamp))
        rd = self._read(path.name)
        self.assertEqual(rd["mtime_ns"], stamp)
        rounded = int(float(stamp))
        with self.assertRaises(ob.BridgeError) as err:
            self._save(path.name, rd, expected_mtime_ns=rounded)
        self.assertEqual(err.exception.code, "changed")
        saved = self._save(path.name, rd, expected_mtime_ns=rounded, expected_mtime_ns_exact=str(stamp))
        self.assertEqual(rd["mtime_ns_exact"], str(stamp))
        self.assertEqual(saved["mtime_ns_exact"], str(path.stat().st_mtime_ns))
        self.assertEqual(saved["version"], self._read(path.name)["version"])
        os.utime(path, ns=(stamp, stamp))
        rd = self._read(path.name)
        os.utime(path, ns=(stamp + 1, stamp + 1))
        with self.assertRaises(ob.BridgeError) as err:
            self._save(path.name, rd, expected_mtime_ns=rounded, expected_mtime_ns_exact=str(stamp))
        self.assertEqual(err.exception.code, "changed")

    def test_bad_compare_fields_never_fall_back_to_a_different_version(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        original = path.read_bytes()
        for invalid in (None, True, 1, "1.5", "+123", "00", " 12", "01", "9" * 50, str(2**63), "123"):
            with self.subTest(value=invalid):
                rd = self._read(path.name)
                with self.assertRaises(ob.BridgeError) as err:
                    self._save(path.name, rd, expected_mtime_ns_exact=invalid)
                self.assertEqual(err.exception.code, "bad_request")
        for invalid in ({"expected_mtime_ns": True}, {"expected_mtime_ns": 2**64},
                        {"expected_version": None}, {"expected_version": "invalid"}):
            with self.subTest(params=invalid):
                with self.assertRaises(ob.BridgeError) as err:
                    self._save(path.name, self._read(path.name), **invalid)
                self.assertEqual(err.exception.code, "bad_request")
        self.assertEqual(path.read_bytes(), original)

    def test_an_identical_replacement_with_the_same_time_still_conflicts(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        rd = self._read(path.name)
        other = self.work / "other"
        other.write_bytes(path.read_bytes())
        os.utime(other, ns=(rd["mtime_ns"], rd["mtime_ns"]))
        other.replace(path)
        with self.assertRaises(ob.BridgeError) as err:
            self._save(path.name, rd, expected_version=rd.get("version"))
        self.assertEqual(err.exception.code, "changed")
        self.assertEqual(path.read_text(), rd["text"])

    def test_only_one_process_can_publish_from_the_same_read(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        rd = self._read("README.md")
        ctx = multiprocessing.get_context("spawn")
        ready, staging, results = ctx.Barrier(2), ctx.Barrier(2), ctx.Queue()
        children = [ctx.Process(target=_edit, args=(self.work, self.omher, rd, value, ready, staging, results))
                    for value in ("first", "second")]
        try:
            for child in children:
                child.start()
            for child in children:
                child.join(15)
                self.assertEqual(child.exitcode, 0)
            written = (self.work / "README.md").read_text()
            self.assertIn(written, ("first", "second"))
            self.assertCountEqual([results.get(timeout=2) for _ in children], [written, "changed"])
        finally:
            for child in children:
                if child.is_alive():
                    child.kill()
                    child.join()
            results.close()

    def test_a_change_during_staging_is_never_overwritten(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        before = self._read(path.name)
        external = b"other editor"

        def intervene(fd):
            path.write_bytes(external)
            os.utime(path, ns=(before["mtime_ns"], before["mtime_ns"]))

        with mock.patch.object(os, "fsync", intervene), self.assertRaises(ob.BridgeError) as err:
            self._save(path.name, before)
        self.assertEqual(err.exception.code, "changed")
        self.assertEqual(path.read_bytes(), external)
        self.assertEqual(list(self.work.glob(".omher-qe-*")), [])

    def test_revoking_the_root_or_quick_edit_during_staging_keeps_the_file(self):
        qe = self.omher / ob.QUICK_EDIT_FILE
        qe.write_text('{"enabled":true}')
        qe.chmod(0o600)
        path = self.work / "README.md"
        for flag in (qe, self.omher / ob.ACTIVE_ROOTS_FILE):
            with self.subTest(flag=flag.name):
                qe.write_text('{"enabled":true}')
                qe.chmod(0o600)
                before = self._read(path.name)
                sync = os.fsync

                def revoke(fd):
                    flag.unlink(missing_ok=True)
                    sync(fd)

                with mock.patch.object(os, "fsync", revoke), self.assertRaises(ob.BridgeError) as err:
                    self._save(path.name, before)
                self.assertEqual(err.exception.code, "forbidden")
                self.assertFalse(flag.exists())
                self.assertEqual(path.read_text(), before["text"])

    def test_non_text_files_are_refused_even_with_a_matching_digest(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        for name, blob in (("bad.txt", b"\xff"), ("nul", b"a\x00b"), ("doc.pdf", b"%PDF-1.6")):
            with self.subTest(name=name):
                path = self.work / name
                path.write_bytes(blob)
                rd = self._read(name)
                self.assertEqual(rd["kind"], "binary")
                with self.assertRaises(ob.BridgeError) as err:
                    self._save(name, {**rd, "mtime_ns": path.stat().st_mtime_ns})
                self.assertEqual(err.exception.code, "forbidden")
                self.assertEqual(path.read_bytes(), blob)

    def test_quick_edit_reports_ineligible_files_as_read_only_and_refuses_writes(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        for name, mode in ((".env.local", 0o600), (".envrc", 0o644), (".git/config", 0o600),
                           ("readonly", 0o444), ("privileged", 0o4755), ("linked", 0o644)):
            with self.subTest(name=name):
                path = self.work / name
                path.write_text("before")
                path.chmod(mode)
                if name == "linked":
                    os.link(path, self.work / "alias")
                rd = self._read(name)
                self.assertFalse(rd["quick_edit_enabled"])
                with self.assertRaises(ob.BridgeError) as err:
                    self._save(name, rd)
                self.assertEqual(err.exception.code, "forbidden")
                self.assertEqual(path.read_text(), "before")

    def test_the_server_opt_in_requires_exactly_the_private_mode(self):
        qe = self.omher / ob.QUICK_EDIT_FILE
        qe.write_text('{"enabled":true}')
        for mode in (0o400, 0o700, 0o640):
            qe.chmod(mode)
            with self.subTest(mode=mode):
                self.assertFalse(self._read("README.md")["quick_edit_enabled"])
        qe.chmod(0o600)
        qe.write_text('{"enabled":false,"enabled":true}')
        self.assertFalse(self._read("README.md")["quick_edit_enabled"])

    def test_replacement_does_not_discard_extended_permissions_or_other_metadata(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        for attrs in (["system.posix_acl_access"], ["user.note"], ["security.capability"]):
            with self.subTest(attrs=attrs), mock.patch.object(os, "listxattr", return_value=attrs, create=True):
                rd = self._read("README.md")
                self.assertFalse(rd["quick_edit_enabled"])
                with self.assertRaises(ob.BridgeError) as err:
                    self._save("README.md", rd)
                self.assertEqual(err.exception.code, "forbidden")
                self.assertEqual((self.work / "README.md").read_text(), rd["text"])

    def _selinux(self, label_of):
        """Every file on an SELinux host lists `security.selinux`; a new file gets its folder's label from policy."""
        if not all(hasattr(os, name) for name in ("listxattr", "getxattr", "setxattr")):
            metadata = {}

            def attrs(file):
                st = os.fstat(file) if isinstance(file, int) else os.stat(file)
                return metadata.setdefault((st.st_dev, st.st_ino), {})

            self.enterContext(mock.patch.multiple(
                os, create=True, listxattr=lambda fd: list(attrs(fd)),
                getxattr=lambda fd, name: attrs(fd)[name],
                setxattr=lambda fd, name, value: attrs(fd).update({name: value}),
            ))
        listed, read = os.listxattr, os.getxattr
        return (mock.patch.object(os, "listxattr", lambda fd: [*listed(fd), "security.selinux"]),
                mock.patch.object(os, "getxattr", lambda fd, name, *a, **k:
                                  label_of(fd) if name == "security.selinux" else read(fd, name, *a, **k)))

    def _labels_without_locking(self, path, stage=None):
        """Check the metadata policy on hosts where the bridge cannot lock files for editing."""
        with path.open("rb") as original, tempfile.TemporaryFile(dir=self.work) as replacement:
            fd, tmp = original.fileno(), replacement.fileno()
            self.assertIsNone(ob._files_editable(-1, fd, os.fstat(fd)))
            before = ob._files_xattrs(fd)
            if stage:
                stage(tmp)
            return before, ob._files_xattrs(fd), ob._files_xattrs(tmp)

    def test_an_selinux_label_the_replacement_receives_again_allows_quick_edit(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        listing, reading = self._selinux(lambda fd: b"unconfined_u:object_r:user_home_t:s0\x00")
        with listing, reading:
            if ob.fcntl is None:
                original, _, replacement = self._labels_without_locking(path)
                self.assertEqual(original, {"security.selinux": b"unconfined_u:object_r:user_home_t:s0\x00"})
                self.assertEqual(replacement, original)
                return
            rd = self._read(path.name)
            self.assertTrue(rd["quick_edit_enabled"])
            self._save(path.name, rd, content="updated")
        self.assertEqual(path.read_text(), "updated")

    def test_an_selinux_label_the_replacement_would_change_is_never_dropped(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        before = path.read_text()

        def label_of(fd):
            if os.path.samestat(path.stat(), os.fstat(fd)):
                return b"unconfined_u:object_r:httpd_sys_content_t:s0\x00"
            return b"unconfined_u:object_r:user_home_t:s0\x00"

        listing, reading = self._selinux(label_of)
        with listing, reading:
            if ob.fcntl is None:
                original, _, replacement = self._labels_without_locking(path)
                self.assertNotEqual(original, replacement)
                self.assertEqual(path.read_text(), before)
                return
            rd = self._read(path.name)
            self.assertTrue(rd["quick_edit_enabled"])
            with self.assertRaises(ob.BridgeError) as err:
                self._save(path.name, rd)
        self.assertEqual(err.exception.code, "forbidden")
        self.assertEqual(err.exception.message, "cannot preserve file permissions")
        self.assertEqual(path.read_text(), before)
        self.assertFalse(list(self.work.glob(".omher-qe-*")))

    def test_an_selinux_label_beside_another_attribute_keeps_the_file_read_only(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        before = path.read_text()
        listing, reading = self._selinux(lambda fd: b"unconfined_u:object_r:user_home_t:s0\x00")
        os.setxattr(path, "user.note", b"keep me")
        with listing, reading:
            if ob.fcntl is None:
                original, _, replacement = self._labels_without_locking(path)
                self.assertIsNone(original)
                self.assertIsNotNone(replacement)
                self.assertEqual(os.getxattr(path, "user.note"), b"keep me")
                return
            rd = self._read(path.name)
            self.assertFalse(rd["quick_edit_enabled"])
            with self.assertRaises(ob.BridgeError) as err:
                self._save(path.name, rd)
        self.assertEqual(err.exception.code, "forbidden")
        self.assertEqual(path.read_text(), before)
        self.assertEqual(os.getxattr(path, "user.note"), b"keep me")

    def test_a_stage_that_inherits_an_attribute_beside_the_label_is_refused(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        before = path.read_text()
        sync = os.fsync

        def inherit(fd):
            st = os.fstat(fd)
            if stat.S_ISREG(st.st_mode) and not os.path.samestat(path.stat(), st):
                os.setxattr(fd, "user.inherited", b"1")
            sync(fd)

        listing, reading = self._selinux(lambda fd: b"unconfined_u:object_r:user_home_t:s0\x00")
        with listing, reading:
            if ob.fcntl is None:
                original, _, replacement = self._labels_without_locking(path, inherit)
                self.assertIsNotNone(original)
                self.assertIsNone(replacement)
                self.assertEqual(path.read_text(), before)
                return
            rd = self._read(path.name)
            self.assertTrue(rd["quick_edit_enabled"])
            with mock.patch.object(os, "fsync", inherit), self.assertRaises(ob.BridgeError) as err:
                self._save(path.name, rd)
        self.assertEqual(err.exception.code, "forbidden")
        self.assertEqual(err.exception.message, "cannot preserve file permissions")
        self.assertEqual(path.read_text(), before)
        self.assertFalse(list(self.work.glob(".omher-qe-*")))

    def test_a_relabel_of_the_original_during_save_is_reported_as_changed(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        before = path.read_text()
        staged = []
        sync = os.fsync

        def stage(fd):
            st = os.fstat(fd)
            if stat.S_ISREG(st.st_mode) and not os.path.samestat(path.stat(), st):
                staged.append(fd)
            sync(fd)

        def label_of(fd):  # relabelled once the stage exists, inside one timestamp tick (ctime does not move here)
            if staged and os.path.samestat(path.stat(), os.fstat(fd)):
                return b"unconfined_u:object_r:httpd_sys_content_t:s0\x00"
            return b"unconfined_u:object_r:user_home_t:s0\x00"

        listing, reading = self._selinux(label_of)
        with listing, reading:
            if ob.fcntl is None:
                original, latest, replacement = self._labels_without_locking(path, stage)
                self.assertEqual(original, replacement)
                self.assertNotEqual(latest, original)
                self.assertEqual(path.read_text(), before)
                return
            rd = self._read(path.name)
            with mock.patch.object(os, "fsync", stage), self.assertRaises(ob.BridgeError) as err:
                self._save(path.name, rd)
        self.assertTrue(staged)
        self.assertEqual(err.exception.code, "changed")
        self.assertEqual(path.read_text(), before)
        self.assertFalse(list(self.work.glob(".omher-qe-*")))

    def test_permissions_inherited_by_the_stage_cannot_broaden_access(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        meta = self._read(path.name)

        def list_attrs(fd):
            if os.path.samestat(path.stat(), os.fstat(fd)):
                return []
            return ["system.posix_acl_access"]

        with mock.patch.object(os, "listxattr", side_effect=list_attrs, create=True):
            with self.assertRaises(ob.BridgeError) as err:
                self._save(path.name, meta)
        self.assertEqual(err.exception.code, "forbidden")
        self.assertEqual(path.read_text(), meta["text"])
        self.assertFalse(list(self.work.glob(".omher-qe-*")))

    def test_staged_file_is_private_and_publication_preserves_ordinary_modes(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        path.chmod(0o775)
        rd = self._read(path.name)
        staged = []
        sync = os.fsync

        def check(fd):
            st = os.fstat(fd)
            if stat.S_ISREG(st.st_mode):
                staged.append(stat.S_IMODE(st.st_mode))
            sync(fd)

        with mock.patch.object(os, "fsync", check):
            self._save(path.name, rd)
        self.assertEqual(staged[0], 0o600)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o775)

    def test_partial_or_altered_stage_never_replaces_the_file(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        before = self._read(path.name)
        sync = os.fsync
        altered = False

        def intervene(fd):
            nonlocal altered
            if not altered:
                altered = True
                os.lseek(fd, 0, os.SEEK_SET)
                os.write(fd, b"wrong!!")
            sync(fd)

        with mock.patch.object(os, "fsync", intervene), self.assertRaises(ob.BridgeError):
            self._save(path.name, before, content="updated")
        self.assertTrue(altered)
        self.assertEqual(path.read_text(), before["text"])
        self.assertFalse(list(self.work.glob(".omher-qe-*")))

    def test_sync_failure_after_publication_is_reported_as_uncertain(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        before = self._read(path.name)
        sync = os.fsync

        def fail_dir_sync(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                raise OSError("directory sync failed")
            sync(fd)

        with mock.patch.object(os, "fsync", fail_dir_sync), self.assertRaises(ob.BridgeError) as err:
            self._save(path.name, before)
        self.assertEqual(err.exception.code, "uncertain")
        self.assertEqual(path.read_text(), "updated")

    def test_external_rewrite_during_directory_sync_cannot_confirm_the_wrong_bytes(self):
        os.environ["OMHER_QUICK_EDIT"] = "1"
        path = self.work / "README.md"
        before = self._read(path.name)
        sync = os.fsync

        def intervene(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                stamp = path.stat().st_mtime_ns
                path.write_bytes(b"outside")
                os.utime(path, ns=(stamp, stamp))
            sync(fd)

        with mock.patch.object(os, "fsync", intervene), self.assertRaises(ob.BridgeError) as err:
            self._save(path.name, before, content="updated")
        self.assertEqual(err.exception.code, "uncertain")
        self.assertEqual(path.read_text(), "outside")

    def test_allowed_roots_and_forbidden_paths(self) -> None:
        res = self._run(self.bridge.op_files_tree({"cwd": str(self.work)}))
        names = [e["name"] for e in res["entries"]]
        self.assertIn("README.md", names)
        self.assertIn("src", names)
        self.assertFalse(res["quick_edit_enabled"])

        # Outside active roots refused
        with self.assertRaises(ob.BridgeError) as ctx:
            self._run(self.bridge.op_files_tree({"cwd": str(self.outside)}))
        self.assertEqual(ctx.exception.code, "forbidden")

        # Dead PID in active-roots.json refused
        ar = self.omher / ob.ACTIVE_ROOTS_FILE
        ar.write_text(json.dumps({"pid": 99999999, "updated_at": 1, "roots": [str(self.work)]}), encoding="utf-8")
        with self.assertRaises(ob.BridgeError) as ctx:
            self._run(self.bridge.op_files_tree({"cwd": str(self.work)}))
        self.assertEqual(ctx.exception.code, "forbidden")

        # System & credential paths refused even if listed in active-roots.json
        for bad in ("/etc", "/proc", "/sys", str(self.omher), str(self.hermes)):
            ar.write_text(json.dumps({"pid": os.getpid(), "updated_at": 1, "roots": [bad]}), encoding="utf-8")
            with self.assertRaises(ob.BridgeError) as ctx:
                self._run(self.bridge.op_files_tree({"cwd": bad}))
            self.assertEqual(ctx.exception.code, "forbidden", bad)

    def test_bot_folder_chat_root_authorized(self) -> None:
        fc = self.omher / ob.FOLDER_CHATS_FILE
        fc.write_text(
            json.dumps({"version": 1, "chats": [{"profile": "default", "cwd": str(self.work), "stored": "s1"}]}),
            encoding="utf-8",
        )
        res = self._run(self.bridge.op_files_tree({"bot": "default"}))
        self.assertEqual(Path(res["root"]).resolve(), self.work.resolve())

    def test_traversal_and_symlink_escape_refused(self) -> None:
        for bad_rel in ("../outside/secret.txt", "escape.txt", "escape_dir/secret.txt", "/etc/passwd"):
            with self.assertRaises(ob.BridgeError) as ctx:
                self._run(self.bridge.op_files_read({"cwd": str(self.work), "path": bad_rel}))
            self.assertIn(ctx.exception.code, ("forbidden", "bad_request"), bad_rel)

    def test_search_skips_git_and_ranks_fuzzy_matches(self) -> None:
        res = self._run(self.bridge.op_files_search({"cwd": str(self.work), "query": "mpy"}))
        paths = [e["path"] for e in res["entries"]]
        self.assertIn("src/main.py", paths)
        self.assertFalse(any(p.startswith(".git/") for p in paths))

    def test_chunked_binary_read_and_25mib_cap(self) -> None:
        blob = os.urandom(1500 * 1024)  # 1.5 MiB > 1 MiB chunk
        bin_file = self.work / "big.bin"
        bin_file.write_bytes(blob)

        chunk1 = self._run(self.bridge.op_files_read({"cwd": str(self.work), "path": "big.bin"}))
        self.assertEqual(chunk1["kind"], "binary")
        self.assertEqual(chunk1["offset"], 0)
        self.assertFalse(chunk1["eof"])

        chunk2 = self._run(
            self.bridge.op_files_read(
                {"cwd": str(self.work), "path": "big.bin", "offset": chunk1["length"], "length": ob.FILES_CHUNK_MAX_BYTES}
            )
        )
        self.assertTrue(chunk2["eof"])
        reassembled = base64.b64decode(chunk1["base64"]) + base64.b64decode(chunk2["base64"])
        self.assertEqual(reassembled, blob)

        # Over 25 MiB refused cleanly
        huge = self.work / "huge.bin"
        with open(huge, "wb") as f:
            f.truncate(ob.FILES_READ_MAX_BYTES + 1)
        with self.assertRaises(ob.BridgeError) as ctx:
            self._run(self.bridge.op_files_read({"cwd": str(self.work), "path": "huge.bin"}))
        self.assertEqual(ctx.exception.code, "too_big")

    def test_quick_edit_disabled_by_default_and_refuses_secrets(self) -> None:
        rd = self._run(self.bridge.op_files_read({"cwd": str(self.work), "path": "README.md"}))
        self.assertEqual(rd["kind"], "text")
        self.assertFalse(rd["quick_edit_enabled"])

        # Disabled by default
        with self.assertRaises(ob.BridgeError) as ctx:
            self._run(
                self.bridge.op_files_write(
                    {
                        "cwd": str(self.work),
                        "path": "README.md",
                        "content": "changed\n",
                        "expected_sha256": rd["sha256"],
                        "expected_mtime_ns": rd["mtime_ns"],
                    }
                )
            )
        self.assertEqual(ctx.exception.code, "forbidden")

        # Enable via owner-only quick-edit.json (0600)
        qe = self.omher / ob.QUICK_EDIT_FILE
        qe.write_text('{"enabled":true}\n', encoding="utf-8")
        os.chmod(qe, 0o644)
        self.assertFalse(ob.is_quick_edit_enabled(self.omher))  # world-readable refused
        os.chmod(qe, 0o600)
        self.assertTrue(ob.is_quick_edit_enabled(self.omher))

        # Secrets & VCS internals always refused even when enabled
        for secret in (".env", ".git/config", "id_rsa", "escape.txt"):
            with self.assertRaises(ob.BridgeError) as ctx:
                self._run(
                    self.bridge.op_files_write(
                        {
                            "cwd": str(self.work),
                            "path": secret,
                            "content": "x",
                            "expected_sha256": "deadbeef",
                            "expected_mtime_ns": 1,
                        }
                    )
                )
            self.assertEqual(ctx.exception.code, "forbidden", secret)

    def test_quick_edit_compare_before_write_and_atomic_replace(self) -> None:
        os.environ["OMHER_QUICK_EDIT"] = "1"
        rd = self._run(self.bridge.op_files_read({"cwd": str(self.work), "path": "src/main.py"}))
        self.assertTrue(rd["quick_edit_enabled"])

        # Mismatched sha256 raises changed
        with self.assertRaises(ob.BridgeError) as ctx:
            self._run(
                self.bridge.op_files_write(
                    {
                        "cwd": str(self.work),
                        "path": "src/main.py",
                        "content": "print('new')\n",
                        "expected_sha256": "0" * 64,
                        "expected_mtime_ns": rd["mtime_ns"],
                    }
                )
            )
        self.assertEqual(ctx.exception.code, "changed")

        # Matching sha256 + mtime_ns writes atomically
        wr = self._run(
            self.bridge.op_files_write(
                {
                    "cwd": str(self.work),
                    "path": "src/main.py",
                    "content": "print('updated')\n",
                    "expected_sha256": rd["sha256"],
                    "expected_mtime_ns": rd["mtime_ns"],
                }
            )
        )
        self.assertEqual((self.work / "src" / "main.py").read_text(encoding="utf-8"), "print('updated')\n")
        self.assertEqual(wr["sha256"], hashlib.sha256(b"print('updated')\n").hexdigest())

        # Second write with stale metadata is refused
        with self.assertRaises(ob.BridgeError) as ctx:
            self._run(
                self.bridge.op_files_write(
                    {
                        "cwd": str(self.work),
                        "path": "src/main.py",
                        "content": "stale\n",
                        "expected_sha256": rd["sha256"],
                        "expected_mtime_ns": rd["mtime_ns"],
                    }
                )
            )
        self.assertEqual(ctx.exception.code, "changed")

    def test_git_status_badges_in_tree(self) -> None:
        if subprocess.run(["git", "init"], cwd=self.work, capture_output=True).returncode != 0:
            self.skipTest("git unavailable")
        subprocess.run(["git", "add", "README.md"], cwd=self.work, check=True, capture_output=True)
        res = self._run(self.bridge.op_files_tree({"cwd": str(self.work)}))
        by_name = {e["name"]: e for e in res["entries"]}
        self.assertEqual(by_name["README.md"].get("git_status"), "A")

    def test_active_roots_owner_only_and_bot_cwd_isolation_and_svg_binary(self) -> None:
        # Loose permissions (0644) on active-roots.json are rejected
        ar = self.omher / ob.ACTIVE_ROOTS_FILE
        os.chmod(ar, 0o644)
        with self.assertRaises(ob.BridgeError) as ctx:
            self._run(self.bridge.op_files_tree({"cwd": str(self.work)}))
        self.assertEqual(ctx.exception.code, "forbidden")
        os.chmod(ar, 0o600)

        # A bot request carrying an arbitrary active-terminal cwd outside its own folder chats is rejected
        with self.assertRaises(ob.BridgeError) as ctx:
            self._run(self.bridge.op_files_tree({"bot": "default", "cwd": str(self.work)}))
        self.assertEqual(ctx.exception.code, "forbidden")

        # SVG files return kind="binary" so the image lightbox displays them safely without raw HTML/code mismatch
        (self.work / "icon.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'></svg>", encoding="utf-8")
        svg = self._run(self.bridge.op_files_read({"cwd": str(self.work), "path": "icon.svg"}))
        self.assertEqual(svg["kind"], "binary")
        self.assertEqual(svg["mime"], "image/svg+xml")

    def test_agent_login_files_stay_private_inside_an_approved_root(self):
        names = {
            ".claude": ".credentials.json", ".codex": "auth.json", ".gemini": "oauth_creds.json",
            ".pi": "auth.json", "special": "account-data", "custom": "other-data",
        }
        for directory, name in names.items():
            (self.work / directory).mkdir()
            (self.work / directory / name).write_text("private", encoding="utf-8")
        env = {"CLAUDE_CONFIG_DIR": str(self.work / "special"), "CODEX_HOME": str(self.work / "custom"),
               "OMHER_QUICK_EDIT": "1"}
        where = {"cwd": str(self.work)}
        with mock.patch.object(Path, "home", return_value=self.work), mock.patch.dict(os.environ, env):
            tree = self._run(self.bridge.op_files_tree({**where, "include_hidden": True}))
            self.assertFalse(set(names) & {e["name"] for e in tree["entries"]})
            for directory, name in names.items():
                with self.subTest(directory=directory):
                    rel = f"{directory}/{name}"
                    search = self._run(self.bridge.op_files_search({**where, "query": name, "include_hidden": True}))
                    self.assertNotIn(rel, {e["path"] for e in search["entries"]})
                    for op, args in (
                        (self.bridge.op_files_tree, {"path": directory}),
                        (self.bridge.op_files_read, {"path": rel}),
                        (self.bridge.op_files_write, {"path": rel, "content": "changed", "expected_sha256": "0"*64,
                                                      "expected_mtime_ns": 1}),
                    ):
                        with self.assertRaises(ob.BridgeError) as err:
                            self._run(op({**where, **args}))
                        self.assertEqual(err.exception.code, "forbidden")
                    self.assertEqual((self.work / rel).read_text(encoding="utf-8"), "private")
            for name in ("auth.json", "oauth_creds.json"):
                self.assertIsNotNone(ob._files_is_write_blocked((name,)))

    def test_forbidden_credential_subtrees_blocked_even_under_home_root(self) -> None:
        # When $HOME (or any parent containing .ssh / .hermes / .omher) is an active root,
        # all four files.* ops must hide and refuse those credential subtrees.
        fake_home = self.base / "home_root"
        (fake_home / ".ssh").mkdir(parents=True)
        (fake_home / ".ssh" / "id_ed25519").write_text("SECRET_KEY\n", encoding="utf-8")
        (fake_home / ".hermes").mkdir()
        (fake_home / ".hermes" / ".env").write_text("API_KEY=1\n", encoding="utf-8")
        (fake_home / ".omher").mkdir()
        (fake_home / ".omher" / "push-config.json").write_text("{}\n", encoding="utf-8")
        (fake_home / "notes.txt").write_text("ok\n", encoding="utf-8")
        ar = self.omher / ob.ACTIVE_ROOTS_FILE
        ar.write_text(json.dumps({"pid": os.getpid(), "updated_at": 1700000000, "roots": [str(fake_home)]}), encoding="utf-8")
        os.chmod(ar, 0o600)

        tree = self._run(self.bridge.op_files_tree({"cwd": str(fake_home), "include_hidden": True}))
        names = {e["name"] for e in tree["entries"]}
        self.assertIn("notes.txt", names)
        for hidden in (".ssh", ".hermes", ".omher"):
            self.assertNotIn(hidden, names)

        found = self._run(self.bridge.op_files_search({"cwd": str(fake_home), "query": "id_ed25519"}))
        self.assertEqual(found["entries"], [])
        found2 = self._run(self.bridge.op_files_search({"cwd": str(fake_home), "query": "push-config"}))
        self.assertEqual(found2["entries"], [])

        for bad_dir in (".ssh", ".hermes", ".omher"):
            with self.assertRaises(ob.BridgeError) as ctx:
                self._run(self.bridge.op_files_tree({"cwd": str(fake_home), "path": bad_dir}))
            self.assertEqual(ctx.exception.code, "forbidden", bad_dir)

        for bad_file in (".ssh/id_ed25519", ".hermes/.env", ".omher/push-config.json"):
            with self.assertRaises(ob.BridgeError) as ctx:
                self._run(self.bridge.op_files_read({"cwd": str(fake_home), "path": bad_file}))
            self.assertEqual(ctx.exception.code, "forbidden", bad_file)

        os.environ["OMHER_QUICK_EDIT"] = "1"
        for bad_file in (".ssh/id_ed25519", ".hermes/.env", ".omher/push-config.json"):
            with self.assertRaises(ob.BridgeError) as ctx:
                self._run(
                    self.bridge.op_files_write(
                        {
                            "cwd": str(fake_home),
                            "path": bad_file,
                            "content": "pwn\n",
                            "expected_sha256": "0" * 64,
                            "expected_mtime_ns": 1,
                        }
                    )
                )
            self.assertEqual(ctx.exception.code, "forbidden", bad_file)


if __name__ == "__main__":
    unittest.main()
