"""The bot picture files (`assets/avatar.<ext>`): read as bridge/AGENTS.md says every file read is, a regular file
only, never through a link, never waiting on a FIFO, bounded by AVATAR_MAX; and the gateway-down write never
writes through a link left at its temporary name."""
import base64
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import omher_bridge as ob  # noqa: E402

PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 16


class AvatarFiles(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.profile = self.root / "profile"
        (self.profile / "assets").mkdir(parents=True)
        self.pic = self.profile / "assets" / "avatar.png"

    def tearDown(self):
        self._tmp.cleanup()

    def test_a_regular_picture_is_read_as_a_data_url(self):
        self.pic.write_bytes(PNG)
        rev, data = ob.read_avatar(self.profile)
        self.assertEqual(rev, self.pic.stat().st_mtime_ns)
        self.assertEqual(data, "data:image/png;base64," + base64.b64encode(PNG).decode("ascii"))

    @unittest.skipUnless(hasattr(os, "symlink") and os.name != "nt", "POSIX symlinks")
    def test_a_linked_picture_is_never_followed(self):
        secret = self.root / "secret.txt"
        secret.write_text("not a picture, outside the profile")
        os.symlink(secret, self.pic)
        self.assertEqual(ob.read_avatar(self.profile), (None, None))
        self.assertIsNone(ob.avatar_rev(self.profile))

    def test_a_linked_assets_folder_cannot_be_read_replaced_or_cleared(self):
        elsewhere = self.root / "other"
        self.pic.parent.rename(elsewhere)
        self.pic.parent.symlink_to(elsewhere, target_is_directory=True)
        original = elsewhere / "avatar.png"
        original.write_bytes(PNG)
        self.assertEqual(ob.read_avatar(self.profile), (None, None))
        self.assertIsNone(ob.avatar_rev(self.profile))
        with self.assertRaises(OSError):
            ob.write_avatar(self.profile, None)
        self.assertEqual(original.read_bytes(), PNG)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "POSIX FIFOs")
    def test_a_fifo_in_place_of_the_picture_is_not_waited_on(self):
        os.mkfifo(self.pic)
        got = []
        t = threading.Thread(target=lambda: got.append(ob.read_avatar(self.profile)), daemon=True)
        t.start()
        t.join(5)
        if t.is_alive():  # unblock the reader so the thread ends, then fail
            with open(self.pic, "wb"):
                pass
            self.fail("read_avatar waited on a FIFO")
        self.assertEqual(got, [(None, None)])

    def test_a_picture_over_the_cap_is_not_read(self):
        self.pic.write_bytes(PNG + b"\0" * ob.AVATAR_MAX)
        self.assertEqual(ob.read_avatar(self.profile), (None, None))

    def test_failed_publication_keeps_the_old_picture_and_removes_the_stage(self):
        for image in (PNG + b"new", b"\xff\xd8\xffother"):
            self.pic.write_bytes(PNG)
            data = "data:image/png;base64," + base64.b64encode(image).decode("ascii")
            with self.subTest(image=image), mock.patch.object(os, "replace", side_effect=OSError("full")):
                with self.assertRaises(OSError):
                    ob.write_avatar(self.profile, data)
                self.assertEqual(list(self.pic.parent.iterdir()), [self.pic])
                self.assertEqual(self.pic.read_bytes(), PNG)

    def test_replacing_a_picture_can_change_its_format_and_clear_it(self):
        self.pic.write_bytes(PNG)
        jpeg = b"\xff\xd8\xffother"
        data = "data:image/jpeg;base64," + base64.b64encode(jpeg).decode("ascii")
        ob.write_avatar(self.profile, data)
        self.assertEqual(ob.read_avatar(self.profile)[1], data)
        self.assertFalse(self.pic.exists())
        ob.write_avatar(self.profile, None)
        self.assertEqual(ob.read_avatar(self.profile), (None, None))

    def test_display_name_fallback_preserves_unreadable_or_invalid_metadata(self):
        path = self.profile / "profile.yaml"
        ob._yaml_safe_load("{}")  # Keep the optional YAML extension loaded when patch.dict restores sys.modules.
        with mock.patch.dict(sys.modules, {"hermes_cli.profiles": None}):
            for raw in (b"description: [", b"[]", b"\xff"):
                with self.subTest(raw=raw):
                    path.write_bytes(raw)
                    with self.assertRaises(ob.BridgeError):
                        ob.write_display_name(self.profile, "이름")
                    self.assertEqual(path.read_bytes(), raw)
            raw = b"description: keep\n"
            path.write_bytes(raw)
            with mock.patch.object(os, "read", side_effect=OSError("unreadable")):
                with self.assertRaises(ob.BridgeError):
                    ob.write_display_name(self.profile, "이름")
            self.assertEqual(path.read_bytes(), raw)

    @unittest.skipUnless(hasattr(os, "symlink") and os.name != "nt", "POSIX symlinks")
    def test_the_offline_write_never_writes_through_a_link_at_its_temporary_name(self):
        victim = self.root / "victim.txt"
        victim.write_text("keep me")
        os.symlink(victim, self.profile / "assets" / "avatar.png.tmp")
        ob.write_avatar(self.profile, "data:image/png;base64," + base64.b64encode(PNG).decode("ascii"))
        self.assertEqual(victim.read_text(), "keep me")
        self.assertEqual(self.pic.read_bytes(), PNG)
        self.assertFalse(os.path.lexists(self.profile / "assets" / "avatar.png.tmp"))


if __name__ == "__main__":
    unittest.main()
