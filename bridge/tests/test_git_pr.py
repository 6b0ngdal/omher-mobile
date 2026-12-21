"""Tests for Wave 3 extended Git diff, commit log, and Pull Request panel ops (BOUNDARY rule 95)."""
from __future__ import annotations

import asyncio
import hashlib
import json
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


def _git_init_repo(repo: Path) -> tuple[str, str]:
    """Create a real local git repository with two commits, a staged edit, a working edit, and an untracked file."""
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test User",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test User",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    def run(args: list[str]) -> str:
        r = subprocess.run(["git", *args], cwd=str(repo), env=env, capture_output=True, text=True, check=True)
        return r.stdout.strip()

    run(["init", "-b", "main"])
    (repo / "app.py").write_text("line1\nline2\nline3\nline4\nline5\n", encoding="utf-8")
    (repo / "test_app.py").write_text("def test_ok():\n    assert True\n", encoding="utf-8")
    run(["add", "."])
    run(["commit", "-m", "initial commit"])
    sha1 = run(["rev-parse", "HEAD"])

    run(["checkout", "-b", "feat/wave3"])
    (repo / "app.py").write_text("line1\nline2\nline3-v2\nline4\nline5\n", encoding="utf-8")
    run(["add", "app.py"])
    run(["commit", "-m", "update app line3"])
    sha2 = run(["rev-parse", "HEAD"])

    # Staged change
    (repo / "test_app.py").write_text("def test_ok():\n    assert 1 == 1\n", encoding="utf-8")
    run(["add", "test_app.py"])

    # Unstaged working change
    (repo / "app.py").write_text("line1\nline2\nline3-v3\nline4\nline5\n", encoding="utf-8")

    # Untracked new file
    (repo / "notes.txt").write_text("hello untracked\nsecond line\n", encoding="utf-8")
    return sha1, sha2


class ExtendedGitPrTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name)
        self.hermes = self.base / "hermes"
        self.omher = self.base / "omher"
        self.repo = self.base / "repo"
        self.outside = self.base / "outside"
        for d in (self.hermes, self.omher, self.repo, self.outside):
            d.mkdir(parents=True, exist_ok=True)
        (self.hermes / "config.yaml").write_text("model: test\n", encoding="utf-8")
        self.sha1, self.sha2 = _git_init_repo(self.repo)
        # Also initialize an outside git repo NOT listed in active-roots.json
        _git_init_repo(self.outside)

        # Register self.repo in active-roots.json for live current PID and in folder-chats.json for bot `default`
        ar = self.omher / ob.ACTIVE_ROOTS_FILE
        ar.write_text(json.dumps({"pid": os.getpid(), "updated_at": 1700000000, "roots": [str(self.repo)]}), encoding="utf-8")
        os.chmod(ar, 0o600)
        fc = self.omher / ob.FOLDER_CHATS_FILE
        fc.write_text(
            json.dumps({"version": 1, "chats": [{"profile": "default", "cwd": str(self.repo), "stored": "s1"}]}),
            encoding="utf-8",
        )
        os.chmod(fc, 0o600)
        self.bridge = ob.Bridge(token="t", hermes_home=self.hermes, omher_home=self.omher)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _run(self, coro):
        return asyncio.run(coro)

    def _working(self):
        return ob.read_diff_ext({"path": str(self.repo)})

    def test_partial_utf8_patches_are_never_marked_as_fully_reviewed(self):
        (self.repo / "app.py").write_text("가" * 25000, encoding="utf-8")
        res = self._working()
        self.assertTrue(res["truncated"])
        self.assertLessEqual(len(res["patch"]), ob.DIFF_MAX)
        files = {f["path"]: f for f in res["files"]}
        self.assertEqual(files["app.py"]["content_digest"], "")
        self.assertEqual(files["notes.txt"]["content_digest"], "")

    def test_untracked_files_are_identified_by_all_bytes_or_declared_incomplete(self):
        path = self.repo / "notes.txt"

        def preview(data):
            path.write_bytes(data)
            res = self._working()
            f = next(f for f in res["files"] if f["path"] == path.name)
            return res["truncated"], f["binary"], f["content_digest"]

        a = preview(b"x" * 9000 + b"\0a")
        b = preview(b"x" * 9000 + b"\0b")
        self.assertEqual(a[:2], (False, True))
        self.assertNotEqual(a[2], b[2])
        self.assertNotEqual(preview(b"a\nb\n")[2], preview(b"a\r\nb\r\n")[2])
        self.assertEqual(preview(b"\0" * (ob.DIFF_EXT_UNTRACKED_PREVIEW_BYTES + 1)), (True, True, ""))
        self.assertEqual(preview(b"a" * ob.DIFF_MAX), (True, False, ""))
        self.assertEqual(preview(b""), (False, False, hashlib.sha256(b"").hexdigest()[:16]))

    def test_untracked_file_replaced_during_read_is_not_reported_as_reviewable(self):
        path = self.repo / "notes.txt"
        opened = ob.os.read
        before = path.stat()

        def swap(fd, size):
            chunk = opened(fd, size)
            if os.path.samestat(before, os.fstat(fd)) and path.stat().st_ino == before.st_ino:
                path.rename(self.repo / "old")
                path.write_bytes(b"new")
            return chunk

        with mock.patch.object(ob.os, "read", side_effect=swap):
            result = ob._read_untracked_preview(self.repo, path.name)
        self.assertEqual(path.read_bytes(), b"new")
        self.assertEqual(result[0], "")
        self.assertEqual(result[3], "")

    def test_status_and_head_failures_never_look_like_a_clean_worktree(self):
        git = ob._git
        for fail in ("status", "diff"):
            def unavailable(argv, *args, **kwargs):
                if argv[0] == fail and (fail == "status" or "HEAD" in argv):
                    return None
                return git(argv, *args, **kwargs)

            with self.subTest(fail=fail), mock.patch.object(ob, "_git", side_effect=unavailable):
                with self.assertRaises(ob.BridgeError) as err:
                    self._working()
                self.assertEqual(err.exception.code, "unavailable")

    def test_unborn_worktree_includes_staged_content_and_nested_untracked_files(self):
        repo = self.base / "new"
        repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        (repo / "first").write_text("first\n")
        subprocess.run(["git", "add", "first"], cwd=repo, check=True)
        (repo / "new").mkdir()
        (repo / "new/next").write_text("next\n")
        res = ob.read_diff_ext({"path": str(repo)})
        self.assertEqual({f["path"] for f in res["files"]}, {"first", "new/next"})
        self.assertIn("+first", res["patch"])
        self.assertIn("+next", res["patch"])

    def test_diff_ext_modes_context_and_untracked_preview(self) -> None:
        # Working mode includes working changes + untracked file preview with content_digest
        res = self._run(self.bridge.op_panel_diff_ext({"bot": "default", "path": str(self.repo), "mode": "working", "context": 3}))
        self.assertEqual(res["mode"], "working")
        by_path = {f["path"]: f for f in res["files"]}
        self.assertIn("app.py", by_path)
        self.assertIn("notes.txt", by_path)
        self.assertTrue(by_path["notes.txt"]["is_untracked"])
        self.assertIn("+hello untracked", by_path["notes.txt"]["patch"])
        self.assertTrue(len(by_path["app.py"]["content_digest"]) == 16)

        # Expanded context returns more context lines
        res_ctx = self._run(self.bridge.op_panel_diff_ext({"bot": "default", "path": str(self.repo), "mode": "working", "context": 5}))
        self.assertEqual(res_ctx["context"], 5)
        self.assertIn(" line1", res_ctx["patch"])

        # Staged mode shows only staged file
        staged = self._run(self.bridge.op_panel_diff_ext({"bot": "default", "path": str(self.repo), "mode": "staged"}))
        self.assertEqual(staged["mode"], "staged")
        self.assertIn("test_app.py", [f["path"] for f in staged["files"]])

        # Commit mode validates sha and shows specific commit diff
        cmt = self._run(self.bridge.op_panel_diff_ext({"bot": "default", "path": str(self.repo), "mode": "commit", "sha": self.sha2}))
        self.assertEqual(cmt["mode"], "commit")
        self.assertIn("line3-v2", cmt["patch"])

        # Branch mode compares base...HEAD
        br = self._run(self.bridge.op_panel_diff_ext({"bot": "default", "path": str(self.repo), "mode": "branch", "base": "main"}))
        self.assertEqual(br["mode"], "branch")
        self.assertEqual(br["base"], "main")
        self.assertIn("line3-v2", br["patch"])

    def test_diff_ext_refuses_flag_injection_bad_sha_and_outside_roots(self) -> None:
        # Refuses -- flag injection in base ref
        for bad_base in ("--output=/tmp/pwn", "-u", "main..HEAD", "main\nfoo", ""):
            if bad_base == "":
                continue
            with self.assertRaises(ob.BridgeError) as ctx:
                self._run(self.bridge.op_panel_diff_ext({"bot": "default", "path": str(self.repo), "mode": "branch", "base": bad_base}))
            self.assertEqual(ctx.exception.code, "bad_request", bad_base)

        # Refuses bad commit SHA
        for bad_sha in ("--exec=id", "zzzzzzz", "123", "abc;rm"):
            with self.assertRaises(ob.BridgeError) as ctx:
                self._run(self.bridge.op_panel_diff_ext({"bot": "default", "path": str(self.repo), "mode": "commit", "sha": bad_sha}))
            self.assertEqual(ctx.exception.code, "bad_request", bad_sha)

        # Refuses invalid context bounds
        with self.assertRaises(ob.BridgeError):
            self._run(self.bridge.op_panel_diff_ext({"bot": "default", "path": str(self.repo), "mode": "working", "context": 999}))

        # Session op refuses folder outside active-roots.json
        with self.assertRaises(ob.BridgeError) as ctx:
            self._run(self.bridge.op_panel_session_diff_ext({"cwd": str(self.outside), "mode": "working"}))
        self.assertEqual(ctx.exception.code, "forbidden")

        # Session op succeeds inside active-roots.json
        ok = self._run(self.bridge.op_panel_session_diff_ext({"cwd": str(self.repo), "mode": "working"}))
        self.assertEqual(ok["mode"], "working")

    def test_git_log_bot_and_session(self) -> None:
        log = self._run(self.bridge.op_panel_git_log({"bot": "default", "path": str(self.repo), "limit": 10}))
        self.assertGreaterEqual(len(log["commits"]), 2)
        self.assertEqual(log["commits"][0]["sha"], self.sha2)
        self.assertEqual(log["commits"][0]["subject"], "update app line3")

        slog = self._run(self.bridge.op_panel_session_git_log({"cwd": str(self.repo), "limit": 5}))
        self.assertEqual(slog["commits"][0]["sha"], self.sha2)

        # Session git_log outside active-roots refused
        with self.assertRaises(ob.BridgeError) as ctx:
            self._run(self.bridge.op_panel_session_git_log({"cwd": str(self.outside), "limit": 5}))
        self.assertEqual(ctx.exception.code, "forbidden")

        # Invalid limit refused
        with self.assertRaises(ob.BridgeError):
            self._run(self.bridge.op_panel_git_log({"bot": "default", "path": str(self.repo), "limit": 500}))

    def _make_fake_gh(self, script_body: str) -> str:
        p = self.base / "fake_gh.sh"
        p.write_text("#!/bin/sh\n" + script_body + "\n", encoding="utf-8")
        os.chmod(p, 0o755)
        return str(p)

    def _pr_target(self):
        return {
            "cwd": str(self.repo), "repo": "acme/demo", "number": 42,
            "method": "squash", "head_sha": "a" * 40, "base_ref": "main",
            "base_sha": "c" * 40, "confirm": True,
        }

    def _pr_cli(self, *, inline="echo '[]'", merge="exit 0", after_review=None, **fields):
        self.writes = self.base / "merge"
        self.writes.unlink(missing_ok=True)
        pr = dict(number=42, url="https://github.com/acme/demo/pull/42", headRefOid="a" * 40, headRefName="feature",
                  baseRefName="main", baseRefOid="c" * 40, state="OPEN", isDraft=False,
                  comments=[], reviews=[], statusCheckRollup=[])
        pr.update(fields)
        return self._make_fake_gh(f"""
if [ "$1 $2" = "pr view" ]; then
  if [ -f "{self.base / 'read-reviews'}" ]; then
    cat <<'CURRENT'
{json.dumps({**pr, **(after_review or {})})}
CURRENT
  else
    cat <<'INITIAL'
{json.dumps(pr)}
INITIAL
  fi
elif [ "$1" = api ]; then
  touch "{self.base / 'read-reviews'}"
  {inline}
elif [ "$1 $2" = "pr merge" ]; then
  printf '%s\\n' "$@" >> "{self.writes}"
  {merge}
else
  exit 2
fi
""")

    def test_merge_requires_current_branch_repo_number_head_base_and_readable_reviews(self):
        for changed in (
            dict(url="https://github.com/other/demo/pull/42"),
            dict(url="https://example.com/acme/demo/pull/42"),
            dict(url="https://github.com/acme/demo/pull/43"),
            dict(number=43, url="https://github.com/acme/demo/pull/43"),
            dict(headRefOid="b" * 40), dict(baseRefName="release"),
            dict(baseRefOid="d" * 40), dict(baseRefOid=None),
            dict(state="CLOSED"), dict(state="MERGED"), dict(isDraft=True), dict(isDraft=None),
            dict(inline="exit 1"), dict(inline="echo 'invalid'"),
        ):
            with self.subTest(changed=changed), mock.patch.object(ob, "_gh_path", return_value=self._pr_cli(**changed)):
                with self.assertRaises(ob.BridgeError):
                    self._run(self.bridge.op_panel_pr_merge(self._pr_target()))
                self.assertFalse(self.writes.exists())

    def test_changed_base_after_review_read_never_reaches_merge(self):
        gh = self._pr_cli(after_review={"baseRefOid": "d" * 40})
        with mock.patch.object(ob, "_gh_path", return_value=gh), self.assertRaises(ob.BridgeError) as ctx:
            self._run(self.bridge.op_panel_pr_merge(self._pr_target()))
        self.assertEqual(ctx.exception.code, "conflict")
        self.assertTrue((self.base / "read-reviews").exists())
        self.assertFalse(self.writes.exists())

    def test_incomplete_comments_checks_and_missing_branch_never_authorize_a_merge(self):
        for changed in (
            dict(comments=[dict(body="Long comment " * 200)]),
            dict(comments=[dict(body="Review")] * 100),
            dict(statusCheckRollup=[dict(name="suite", status="COMPLETED")] * 101),
            dict(headRefName=None), dict(headRefName=""), dict(headRefName="wrong\nname"),
        ):
            with self.subTest(field=next(iter(changed))), mock.patch.object(ob, "_gh_path", return_value=self._pr_cli(**changed)):
                with self.assertRaises(ob.BridgeError):
                    self._run(self.bridge.op_panel_pr_merge(self._pr_target()))
                self.assertFalse(self.writes.exists())

    def test_timeout_after_dispatch_does_not_run_another_merge(self):
        with mock.patch.object(ob, "_gh_path", return_value=self._pr_cli(merge="exec sleep 5")), \
                mock.patch.object(ob, "PR_PANEL_TIMEOUT", 0.5):
            with self.assertRaises(ob.BridgeError) as ctx:
                self._run(self.bridge.op_panel_pr_merge(self._pr_target()))
            self.assertEqual(ctx.exception.code, "merge_unknown")
            self.assertEqual(self.writes.read_text().splitlines().count("merge"), 1)

    def test_incomplete_or_ambiguous_merge_target_never_writes(self):
        with mock.patch.object(ob, "_gh_path", return_value=self._pr_cli()):
            for bad in (
                dict(repo=None), dict(repo="acme/.."), dict(repo="--admin"),
                dict(base_ref=""), dict(base_sha=None), dict(number=True),
                dict(confirm=1), dict(bot="default"), dict(path=123),
            ):
                with self.subTest(bad=bad), self.assertRaises(ob.BridgeError):
                    self._run(self.bridge.op_panel_pr_merge({**self._pr_target(), **bad}))
            self.assertFalse(self.writes.exists())

    def test_a_queued_merge_is_not_reported_as_merged(self):
        with mock.patch.object(ob, "_gh_path", return_value=self._pr_cli(merge="echo 'Added to merge queue'")):
            result = self._run(self.bridge.op_panel_pr_merge(self._pr_target()))
        self.assertFalse(result["merged"])

    def test_the_workspace_wins_over_inherited_git_and_gh_env(self):
        gh = self._pr_cli(merge="""
if [ -n "$GH_REPO$GH_HOST$GIT_DIR$GIT_CONFIG_COUNT" ]; then exit 3; fi
echo 'Added to merge queue'""")
        with mock.patch.object(ob, "_gh_path", return_value=gh), mock.patch.dict(
            os.environ, GH_REPO="other/demo", GH_HOST="example.com", GIT_DIR="/tmp/other", GIT_CONFIG_COUNT="0"
        ):
            result = self._run(self.bridge.op_panel_pr_merge(self._pr_target()))
        self.assertFalse(result["merged"])
        self.assertEqual(self.writes.read_text().splitlines(), [
            "pr", "merge", "42", "--squash", "--match-head-commit", "a" * 40, "--repo", "github.com/acme/demo"
        ])

    def test_unreadable_inline_comments_are_distinct_from_no_comments(self):
        for inline in ("exit 1", "echo 'not JSON'", "echo '{}'", "echo '[false]'"):
            with self.subTest(inline=inline):
                result = ob.read_pr_threads(self.repo, gh=self._pr_cli(inline=inline))
                self.assertEqual(result["status"], "error")
        empty = ob.read_pr_threads(self.repo, gh=self._pr_cli())
        self.assertEqual(empty["status"], "ok")
        self.assertEqual(empty["threads"], [])
        self.assertEqual(empty["target"]["head_sha"], "a" * 40)

    def test_repeated_confirmation_while_the_first_merge_is_pending_only_runs_once(self):
        async def submit_twice():
            entered, release = threading.Event(), threading.Event()
            run = ob._run_gh_capped

            def pause(argv, *args, **kwargs):
                if argv[1:3] == ["pr", "merge"] and not entered.is_set():
                    entered.set()
                    if not release.wait(5):
                        raise AssertionError("merge not released")
                return run(argv, *args, **kwargs)

            with mock.patch.object(ob, "_gh_path", return_value=self._pr_cli()), mock.patch.object(ob, "_run_gh_capped", pause):
                first = asyncio.create_task(self.bridge.op_panel_pr_merge(self._pr_target()))
                try:
                    self.assertTrue(await asyncio.to_thread(entered.wait, 3))
                    with self.assertRaises(ob.BridgeError) as second:
                        await self.bridge.op_panel_pr_merge(self._pr_target())
                    self.assertEqual(second.exception.code, "busy")
                finally:
                    release.set()
                    await first
            self.assertEqual(self.writes.read_text().splitlines().count("merge"), 1)

        self._run(submit_twice())

    def test_pr_view_check_log_threads_and_merge_safety(self) -> None:
        fake_sha = "a" * 40
        recorded_argv = self.base / "merge_argv.txt"
        pinned = {"repo": "acme/demo", "base_ref": "main", "base_sha": "c" * 40}
        gh_ok = self._make_fake_gh(f"""
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  case "$*" in
    *comments*)
      cat <<'EOF'
{{"number":42,"url":"https://github.com/acme/demo/pull/42","headRefOid":"{fake_sha}","baseRefName":"main","baseRefOid":"{'c' * 40}","comments":[{{"id":"c1","author":{{"login":"alice"}},"body":"Please fix lint","createdAt":"2026-12-10T00:00:00Z"}}],"reviews":[]}}
EOF
      exit 0 ;;
    *)
      state=OPEN
      if [ -f "{recorded_argv}" ]; then state=MERGED; fi
      cat <<EOF
{{"number":42,"title":"Add Wave 3 PR panel","body":"Summary","baseRefOid":"{'c' * 40}","state":"$state","url":"https://github.com/acme/demo/pull/42","headRefName":"feat/wave3","baseRefName":"main","headRefOid":"{fake_sha}","mergeable":"MERGEABLE","reviewDecision":"APPROVED","isDraft":false,"reviews":[],"statusCheckRollup":[{{"name":"unit-tests","status":"COMPLETED","conclusion":"FAILURE","detailsUrl":"https://github.com/acme/demo/actions/runs/987654321"}}]}}
EOF
      exit 0 ;;
  esac
fi
if [ "$1" = "api" ]; then
  echo '[{{"id":101,"user":{{"login":"bob"}},"body":"Add boundary check","path":"src/app.ts","line":12,"created_at":"2026-12-10T01:00:00Z"}}]'
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "view" ]; then
  [ "$5" = "--repo" ] && [ "$6" = "github.com/acme/demo" ] || exit 1
  echo "FAIL test_boundary: expected confirm=true (token ghp_secret1234567890)"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "merge" ]; then
  printf '%s\n' "$@" > "{recorded_argv}"
  echo "Merged pull request #42"
  exit 0
fi
exit 1
""")

        # pr_view
        view = ob.read_pr_view(self.repo, gh=gh_ok)
        self.assertEqual(view["status"], "ok")
        self.assertEqual(view["pr"]["number"], 42)
        self.assertEqual(view["pr"]["headRefOid"], fake_sha)
        self.assertEqual(view["pr"]["statusCheckRollup"][0]["run_id"], 987654321)

        # pr_check_log scrubs tokens and rejects non-numeric run_id
        log = ob.read_pr_check_log(self.repo, 987654321, repo="acme/demo", gh=gh_ok)
        self.assertIn("FAIL test_boundary", log["log"])
        self.assertNotIn("ghp_secret1234567890", log["log"])
        self.assertIn("[redacted]", log["log"])
        for bad_id in ("--admin", "123;id", 0, -5, True):
            with self.assertRaises(ob.BridgeError):
                ob.read_pr_check_log(self.repo, bad_id, repo="acme/demo", gh=gh_ok)

        for wrong_repo, run in (("elsewhere/demo", 987654321), ("acme/demo", 123)):
            with self.assertRaises(ob.BridgeError):
                ob.read_pr_check_log(self.repo, run, repo=wrong_repo, gh=gh_ok)

        # pr_threads returns both issue comments and inline review comments
        th = ob.read_pr_threads(self.repo, gh=gh_ok)
        self.assertEqual(th["status"], "ok")
        self.assertEqual(len(th["threads"]), 2)
        self.assertEqual(th["threads"][1]["path"], "src/app.ts")

        # pr_merge refuses missing/false confirm, bad head_sha, bad method
        with self.assertRaises(ob.BridgeError):
            ob.run_pr_merge(self.repo, number=42, method="squash", head_sha=fake_sha, confirm=False, gh=gh_ok, **pinned)
        with self.assertRaises(ob.BridgeError):
            ob.run_pr_merge(self.repo, number=42, method="squash", head_sha="short", confirm=True, gh=gh_ok, **pinned)
        with self.assertRaises(ob.BridgeError):
            ob.run_pr_merge(self.repo, number=42, method="admin", head_sha=fake_sha, confirm=True, gh=gh_ok, **pinned)
        with self.assertRaises(ob.BridgeError):
            ob.run_pr_merge(self.repo, number=42, method="--admin", head_sha=fake_sha, confirm=True, gh=gh_ok, **pinned)

        # pr_merge succeeds only with confirm=True + 40-hex head_sha + allowed method, and passes --match-head-commit
        merged = ob.run_pr_merge(self.repo, number=42, method="squash", head_sha=fake_sha, confirm=True, gh=gh_ok, **pinned)
        self.assertTrue(merged["merged"])
        args = recorded_argv.read_text(encoding="utf-8").splitlines()
        self.assertEqual(args, ["pr", "merge", "42", "--squash", "--match-head-commit", fake_sha,
                                "--repo", "github.com/acme/demo"])
        self.assertNotIn("--admin", args)

    def test_pr_view_handles_unauthenticated_and_head_mismatch(self) -> None:
        gh_unauth = self._make_fake_gh('echo "To get started with GitHub CLI, please run: gh auth login" >&2; exit 1')
        res = ob.read_pr_view(self.repo, gh=gh_unauth)
        self.assertEqual(res["status"], "unauthenticated")

        gh_mismatch = self._pr_cli(merge='echo "Head branch was modified (head sha mismatch)." >&2; exit 1')
        with self.assertRaises(ob.BridgeError) as ctx:
            ob.run_pr_merge(self.repo, repo="acme/demo", number=42, method="merge", head_sha="a" * 40,
                            base_ref="main", base_sha="c" * 40, confirm=True, gh=gh_mismatch)
        self.assertEqual(ctx.exception.code, "conflict")
        self.assertTrue(self.writes.exists())

    def test_log_cannot_be_substituted_by_a_check_url_on_another_host(self):
        for url in ("https://example.com/acme/demo/actions/runs/10", "https://github.com/other/demo/actions/runs/10"):
            gh = self._pr_cli(statusCheckRollup=[{"name": "build", "detailsUrl": url}])
            view = ob.read_pr_view(self.repo, gh=gh)
            self.assertIsNone(view["pr"]["statusCheckRollup"][0]["run_id"])

    def test_failed_merge_after_dispatch_is_unconfirmed(self):
        with mock.patch.object(ob, "_gh_path", return_value=self._pr_cli(merge="exit 1")):
            with self.assertRaises(ob.BridgeError) as ctx:
                self._run(self.bridge.op_panel_pr_merge(self._pr_target()))
            self.assertEqual(ctx.exception.code, "merge_unknown")
            self.assertEqual(self.writes.read_text().splitlines().count("merge"), 1)


if __name__ == "__main__":
    unittest.main()
