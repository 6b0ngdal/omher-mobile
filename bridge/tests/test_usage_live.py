"""BOUNDARY rule 89: a Claude or Antigravity login's live usage. Off unless OMHER_USAGE_ONLINE=1; one request per login
per 5 minutes (1 after a failure); the token goes only to the fetcher and never into a result; a failure is silent. The
endpoints' answers are fixed fixtures (the shapes Anthropic's /api/oauth/usage and Antigravity's quota summary return),
so no test uses the network."""
from __future__ import annotations

import base64
import http.client
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import omher_bridge as ob  # noqa: E402

NOW = 1796100000.0
SECRET = "sk-ant-oat01-SECRET-TOKEN-VALUE"
AGY_SECRET = "ya29.AGY-SECRET-ACCESS-TOKEN"
AGY_REFRESH = "1//AGY-SECRET-REFRESH-TOKEN"
AGY_CLIENT_SECRET = "GOCSPX-AGY-SECRET-CLIENT"
AGY_ANSWER = {
    "buckets": [
        {"bucketId": "gemini-5h", "remainingFraction": 0.875, "resetTime": "2026-12-01T21:00:00Z"},
        {"bucketId": "gemini-weekly", "remainingFraction": 0.424, "resetTime": "2026-12-06T00:00:00Z"},
        {"bucketId": "3p-5h", "remainingFraction": 1.0, "resetTime": "1970-01-01T00:00:00Z"},
        {"bucketId": "3p-weekly", "remainingFraction": 0.15, "resetTime": "2026-12-07T00:00:00Z"},
    ]
}
AGY_GROUPED_ANSWER = {
    "groups": [
        {
            "displayName": "Gemini",
            "description": "Gemini models",
            "buckets": [
                {"bucketId": "gemini-5h", "remainingFraction": 0.898, "resetTime": "2026-12-01T21:00:00Z"},
                {"bucketId": "gemini-weekly", "remainingFraction": 0.266, "resetTime": "2026-12-06T00:00:00Z"},
            ],
        },
        {
            "displayName": "Other",
            "description": "Third-party models",
            "buckets": [
                {"bucketId": "3p-5h", "remainingFraction": 1.0, "resetTime": "1970-01-01T00:00:00Z"},
                {"bucketId": "3p-weekly", "remainingFraction": 0.5, "resetTime": "2026-12-07T00:00:00Z"},
            ],
        },
    ]
}
ANSWER = {
    "five_hour": None,
    "seven_day": {"utilization": 54.0, "resets_at": "2026-12-05T16:00:00.391640+00:00"},
    "seven_day_opus": None,
    "limits": [
        {"kind": "weekly_all", "percent": 54, "resets_at": "2026-12-05T16:00:00+00:00", "scope": None},
        {"kind": "weekly_scoped", "percent": 72, "resets_at": "2026-12-05T16:00:00+00:00",
         "scope": {"model": {"id": None, "display_name": "Fable"}}},
    ],
}
BOTH = dict(ANSWER, five_hour={"utilization": 12.4, "resets_at": "2026-12-01T20:00:00+00:00"})


class LiveUsage(unittest.TestCase):
    def setUp(self):
        ob._claude_live_cache.clear()
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.home = Path(d.name)
        self.addCleanup(ob._claude_live_cache.clear)
        env = mock.patch.dict(os.environ, {ob.USAGE_ONLINE_ENV: "1", "ANTIGRAVITY_APP_DATA_DIR": ""})
        env.start()
        self.addCleanup(env.stop)

    def login(self, folder: Path, expires_ms: float | None = None, token: str = SECRET) -> Path:
        folder.mkdir(parents=True, exist_ok=True)
        oauth = {"accessToken": token, "refreshToken": "REFRESH-SECRET", "subscriptionType": "max",
                 "expiresAt": (NOW + 3600) * 1000 if expires_ms is None else expires_ms}
        (folder / ".credentials.json").write_text(json.dumps({"claudeAiOauth": oauth}))
        return folder

    def read(self, now: float = NOW) -> dict:
        r = ob.read_usage(self.home, now=now, which=lambda _: None)
        return {p["id"]: p for p in r["providers"]}

    def test_weekly_percent_reset_and_a_models_own_week_from_the_answer(self):
        self.login(self.home / ".claude")
        with mock.patch.object(ob, "_claude_live_get", return_value=ANSWER) as get:
            p = self.read()["claude"]
        get.assert_called_once_with(SECRET)
        self.assertEqual(p["plan"], "max")
        self.assertEqual(p["state"], "ok")
        self.assertEqual(p["windows"], [
            {"label": "Weekly", "used_percent": 54.0, "resets_at": 1796486400.391640},
            {"label": "Weekly (Fable)", "used_percent": 72.0, "resets_at": 1796486400.0, "model": "fable"}])
        self.assertNotIn(SECRET, json.dumps(p))
        self.assertNotIn("REFRESH", json.dumps(p))

    def test_five_hour_and_weekly_and_near_state(self):
        self.login(self.home / ".claude")
        body = dict(BOTH, seven_day={"utilization": 83.0, "resets_at": "2026-12-05T16:00:00+00:00"})
        with mock.patch.object(ob, "_claude_live_get", return_value=body):
            p = self.read()["claude"]
        self.assertEqual([(w["label"], w["used_percent"]) for w in p["windows"]],
                         [("5 hours", 12.4), ("Weekly", 83.0), ("Weekly (Fable)", 72.0)])
        self.assertEqual(p["state"], "near")

    def test_off_by_default_never_reads_the_token_or_asks(self):
        self.login(self.home / ".claude")
        with mock.patch.dict(os.environ, {ob.USAGE_ONLINE_ENV: ""}), \
                mock.patch.object(ob, "_claude_live_get", side_effect=AssertionError("asked")):
            self.assertEqual(self.read(), {})

    def test_asked_once_in_five_minutes_then_again(self):
        self.login(self.home / ".claude")
        with mock.patch.object(ob, "_claude_live_get", return_value=ANSWER) as get:
            self.read(NOW)
            self.read(NOW + 299)
            self.assertEqual(get.call_count, 1)
            self.read(NOW + 301)
            self.assertEqual(get.call_count, 2)

    def test_a_failure_is_silent_keeps_the_last_good_answer_and_waits_a_minute(self):
        self.login(self.home / ".claude")
        with mock.patch.object(ob, "_claude_live_get", return_value=ANSWER):
            self.read(NOW)
        boom = mock.Mock(side_effect=OSError(f"Bearer {SECRET} refused"))
        with mock.patch.object(ob, "_claude_live_get", boom):
            p = self.read(NOW + 400)["claude"]
            self.assertEqual(p["windows"][0]["used_percent"], 54.0)
            self.read(NOW + 430)
            self.assertEqual(boom.call_count, 1)
            self.read(NOW + 461)
            self.assertEqual(boom.call_count, 2)

    def test_a_failure_with_no_earlier_answer_shows_nothing_but_the_cli_is_still_connected(self):
        self.login(self.home / ".claude")
        with mock.patch.object(ob, "_claude_live_get", side_effect=ValueError("status 429")):
            r = ob.read_usage(self.home, now=NOW, which=lambda c: "/bin/claude" if c == "claude" else None)
        self.assertEqual(r["providers"], [{"id": "claude", "windows": [], "state": "connected", "source_mtime": None}])

    def test_an_expired_token_is_not_sent(self):
        self.login(self.home / ".claude", expires_ms=(NOW - 1) * 1000)
        with mock.patch.object(ob, "_claude_live_get", side_effect=AssertionError("asked")):
            self.assertEqual(self.read(), {})

    def test_each_omher_account_is_asked_with_its_own_token(self):
        self.login(self.home / ".claude", token="tok-default")
        self.login(self.home / ".omher/accounts/claude/work", token="tok-work")
        (self.home / ".omher/accounts/claude/work/account.json").write_text('{"label": "Work"}')
        (self.home / ".omher/accounts/claude/work/.claude.json").write_text(
            '{"oauthAccount": {"emailAddress": "w@example.com"}}')
        (self.home / ".claude.json").write_text('{"oauthAccount": {"emailAddress": "o@example.com"}}')
        answers = {"tok-default": ANSWER, "tok-work": BOTH}
        with mock.patch.object(ob, "_claude_live_get", side_effect=lambda t: answers[t]) as get:
            p = self.read()["claude"]
        self.assertEqual(sorted(c.args[0] for c in get.call_args_list), ["tok-default", "tok-work"])
        rows = {a["email"]: a for a in p["accounts"]}
        self.assertEqual(rows["o@example.com"]["used_percent"], 54.0)
        self.assertEqual(rows["w@example.com"]["used_percent"], 54.0)
        self.assertNotIn("tok-", json.dumps(p))

    def test_a_bad_answer_shape_is_dropped(self):
        self.login(self.home / ".claude")
        junk = {"five_hour": {"utilization": "9"}, "seven_day": {"utilization": True}, "limits": "x"}
        with mock.patch.object(ob, "_claude_live_get", return_value=junk):
            self.assertEqual(self.read(), {})

    def test_claude_weekly_scoped_fable_preserves_model_and_returns_account_plan_checked_at(self):
        self.login(self.home / ".claude")
        (self.home / ".claude.json").write_text(json.dumps({"oauthAccount": {"emailAddress": "claude-user@example.com"}}))
        with mock.patch.object(ob, "_claude_live_get", return_value=ANSWER):
            p = self.read(NOW)["claude"]
        self.assertEqual(p["plan"], "max")
        self.assertEqual(p["account"], "claude-user@example.com")
        self.assertEqual(p["checked_at"], NOW)
        self.assertEqual(p["windows"], [
            {"label": "Weekly", "used_percent": 54.0, "resets_at": 1796486400.391640},
            {"label": "Weekly (Fable)", "used_percent": 72.0, "resets_at": 1796486400.0, "model": "fable"}])

    def test_manual_refresh_bypasses_five_minute_cache_with_30s_cooldown(self):
        self.login(self.home / ".claude")
        with mock.patch.object(ob, "_claude_live_get", return_value=ANSWER) as get:
            p1 = ob.read_usage(self.home, now=NOW, which=lambda _: None)["providers"][0]
            self.assertEqual(p1["checked_at"], NOW)
            # < 30s 이내 refresh=True: 재조회 없이 캐시 반환 및 checked_at 유지
            p2 = ob.read_usage(self.home, now=NOW + 20, which=lambda _: None, refresh=True)["providers"][0]
            self.assertEqual(get.call_count, 1)
            self.assertEqual(p2["checked_at"], NOW)
            # >= 30s 경과 후 refresh=True: 5분 이내여도 재조회 및 checked_at 갱신
            p3 = ob.read_usage(self.home, now=NOW + 31, which=lambda _: None, refresh=True)["providers"][0]
            self.assertEqual(get.call_count, 2)
            self.assertEqual(p3["checked_at"], NOW + 31)

    def test_invalid_or_empty_resets_at_is_omitted_instead_of_current_time(self):
        self.login(self.home / ".claude")
        bad = {
            "five_hour": {"utilization": 25.0, "resets_at": ""},
            "seven_day": {"utilization": 40.0, "resets_at": "not-an-iso-timestamp"},
            "limits": [
                {
                    "kind": "weekly_scoped",
                    "percent": 15,
                    "resets_at": "invalid-date",
                    "scope": {"model": {"display_name": "Fable"}},
                }
            ],
        }
        with mock.patch.object(ob, "_claude_live_get", return_value=bad):
            p = self.read(NOW)["claude"]
        self.assertEqual(len(p["windows"]), 3)
        for w in p["windows"]:
            self.assertNotIn("resets_at", w)


def _jwt_with_email(email: str) -> str:
    hdr = base64.urlsafe_b64encode(b'{"alg":"RS256"}').decode("ascii").rstrip("=")
    pay = base64.urlsafe_b64encode(json.dumps({"email": email}).encode("utf-8")).decode("ascii").rstrip("=")
    return f"{hdr}.{pay}.sig"


class AntigravityLiveUsage(unittest.TestCase):
    def setUp(self):
        if hasattr(ob, "_agy_live_cache"):
            ob._agy_live_cache.clear()
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.home = Path(d.name)
        env = mock.patch.dict(os.environ, {ob.USAGE_ONLINE_ENV: "1", "ANTIGRAVITY_APP_DATA_DIR": ""})
        env.start()
        self.addCleanup(env.stop)

    def tearDown(self):
        if hasattr(ob, "_agy_live_cache"):
            ob._agy_live_cache.clear()

    def write_agy_token(self, *, keyring: bool = True, id_token_email: str | None = "agy-primary@example.com",
                        jwt_email: str | None = "agy-jwt@example.com", expiry: str = "2026-12-05T00:00:00Z",
                        folder: Path | None = None) -> Path:
        root = folder or (self.home / ".gemini" / "antigravity-cli")
        root.mkdir(parents=True, exist_ok=True)
        payload: dict = {
            "token": {
                "access_token": AGY_SECRET,
                "refresh_token": AGY_REFRESH,
                "token_type": "Bearer",
                "expiry": expiry,
            },
            "client_secret": AGY_CLIENT_SECRET,
        }
        if id_token_email is not None:
            payload["id_token_email"] = id_token_email
        if jwt_email is not None:
            payload["id_token"] = _jwt_with_email(jwt_email)
        raw = json.dumps(payload).encode("utf-8")
        text = ("go-keyring-base64:" + base64.b64encode(raw).decode("ascii")) if keyring else raw.decode("utf-8")
        path = root / "antigravity-oauth-token"
        path.write_text(text, encoding="utf-8")
        return path

    def read(self, now: float = NOW, refresh: bool = False) -> dict:
        r = ob.read_usage(self.home, now=now, which=lambda _: None, refresh=refresh)
        return {p["id"]: p for p in r["providers"]}

    def _fake_https(self, responses: list[tuple[int, dict, dict | str]]):
        calls: list[dict] = []

        class FakeResp:
            def __init__(self, status: int, headers: dict, body: dict | str):
                self.status = status
                self._headers = headers
                self._body = json.dumps(body).encode("utf-8") if isinstance(body, dict) else body.encode("utf-8")

            def getheader(self, name: str, default=None):
                for k, v in self._headers.items():
                    if k.lower() == name.lower():
                        return v
                return default

            def read(self, _n: int = -1):
                return self._body

        class FakeConn:
            def __init__(self, host: str, timeout: float = 15.0):
                self.host = host
                self.timeout = timeout

            def request(self, method: str, path: str, body=None, headers=None):
                calls.append({"host": self.host, "method": method, "path": path, "body": body, "headers": headers or {}})

            def getresponse(self):
                status, headers, body = responses.pop(0)
                return FakeResp(status, headers, body)

            def close(self):
                pass

        return FakeConn, calls

    def test_agy_live_parses_four_buckets_and_preserves_zero_epoch_without_stale(self):
        self.write_agy_token()
        fake_conn, calls = self._fake_https([(200, {}, AGY_ANSWER)])
        with mock.patch.object(http.client, "HTTPSConnection", fake_conn):
            p = self.read(NOW)["agy"]
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["host"], "daily-cloudcode-pa.googleapis.com")
        self.assertEqual(calls[0]["method"], "POST")
        self.assertEqual(calls[0]["path"], "/v1internal:retrieveUserQuotaSummary")
        self.assertEqual(calls[0]["headers"].get("Authorization"), f"Bearer {AGY_SECRET}")
        self.assertEqual(p["state"], "near")
        self.assertEqual(p["account"], "agy-primary@example.com")
        self.assertEqual(p["checked_at"], NOW)
        by_id = {w["id"]: w for w in p["windows"]}
        self.assertEqual(by_id["5h"], {"id": "5h", "label": "5h", "used_percent": 12.5, "resets_at": 1796158800.0})
        self.assertEqual(by_id["week"], {"id": "week", "label": "Weekly", "used_percent": 57.6, "resets_at": 1796515200.0})
        # 1970-01-01T00:00:00Z (epoch 0) 버킷은 resets_at을 생략해 stale: True로 날리지 않아야 한다.
        self.assertEqual(by_id["3p-5h"], {"id": "3p-5h", "label": "Other 5h", "scope": "Other models", "used_percent": 0.0})
        self.assertNotIn("resets_at", by_id["3p-5h"])
        self.assertNotIn("stale", by_id["3p-5h"])
        self.assertEqual(by_id["3p-week"], {
            "id": "3p-week", "label": "Other Weekly", "scope": "Other models",
            "used_percent": 85.0, "resets_at": 1796601600.0,
        })
        dumped = json.dumps(p)
        for secret in (AGY_SECRET, AGY_REFRESH, AGY_CLIENT_SECRET, "go-keyring-base64"):
            self.assertNotIn(secret, dumped)

    def test_agy_live_parses_nested_groups_buckets_response(self):
        self.write_agy_token()
        fake_conn, calls = self._fake_https([(200, {}, AGY_GROUPED_ANSWER)])
        with mock.patch.object(http.client, "HTTPSConnection", fake_conn):
            providers = self.read(NOW)
        self.assertEqual(len(calls), 1)
        self.assertIn("agy", providers)
        p = providers["agy"]
        self.assertEqual(p["state"], "near")
        self.assertEqual(p["account"], "agy-primary@example.com")
        by_id = {w["id"]: w for w in p["windows"]}
        self.assertEqual(by_id["5h"], {"id": "5h", "label": "5h", "used_percent": 10.2, "resets_at": 1796158800.0})
        self.assertEqual(by_id["week"], {"id": "week", "label": "Weekly", "used_percent": 73.4, "resets_at": 1796515200.0})
        self.assertEqual(by_id["3p-5h"], {"id": "3p-5h", "label": "Other 5h", "scope": "Other models", "used_percent": 0.0})
        self.assertNotIn("resets_at", by_id["3p-5h"])
        self.assertEqual(by_id["3p-week"], {
            "id": "3p-week", "label": "Other Weekly", "scope": "Other models",
            "used_percent": 50.0, "resets_at": 1796601600.0,
        })
        dumped = json.dumps(p)
        for secret in (AGY_SECRET, AGY_REFRESH, AGY_CLIENT_SECRET):
            self.assertNotIn(secret, dumped)

    def test_agy_live_sends_versioned_cli_user_agent_so_summary_includes_gemini_weekly_and_5h(self):
        import re
        self.write_agy_token()
        calls: list[dict] = []
        only_3p = {
            "groups": [{
                "displayName": "Claude and GPT models",
                "buckets": [
                    {"bucketId": "3p-weekly", "remainingFraction": 0.5, "resetTime": "2026-12-07T10:11:21Z"},
                    {"bucketId": "3p-5h", "remainingFraction": 1.0},
                ],
            }]
        }

        class FakeResp:
            status = 200

            def __init__(self, payload: dict):
                self._body = json.dumps(payload).encode("utf-8")

            def getheader(self, _name: str, default=None):
                return default

            def read(self, _n: int = -1):
                return self._body

        class FakeConn:
            def __init__(self, host: str, timeout: float = 15.0):
                self.host = host
                self._ua = ""

            def request(self, method: str, path: str, body=None, headers=None):
                hdrs = headers or {}
                self._ua = str(hdrs.get("User-Agent") or "")
                calls.append({"host": self.host, "method": method, "path": path, "body": body, "headers": hdrs})

            def getresponse(self):
                if re.match(r"^antigravity/cli/\d+\.\d+\.\d+", self._ua):
                    return FakeResp(AGY_GROUPED_ANSWER)
                return FakeResp(only_3p)

            def close(self):
                pass

        with mock.patch.object(http.client, "HTTPSConnection", FakeConn):
            providers = self.read(NOW)
        self.assertEqual([c["path"] for c in calls], ["/v1internal:retrieveUserQuotaSummary"])
        self.assertRegex(calls[0]["headers"].get("User-Agent", ""), r"^antigravity/cli/\d+\.\d+\.\d+")
        by_id = {w["id"]: w for w in providers["agy"]["windows"]}
        self.assertEqual(set(by_id), {"5h", "week", "3p-5h", "3p-week"})
        self.assertEqual(by_id["week"], {"id": "week", "label": "Weekly", "used_percent": 73.4, "resets_at": 1796515200.0})
        self.assertEqual(by_id["5h"], {"id": "5h", "label": "5h", "used_percent": 10.2, "resets_at": 1796158800.0})

    def test_agy_user_agent_reads_local_cli_log_version_or_falls_back_safely(self):
        tok_path = self.write_agy_token()
        log_path = tok_path.parent / "cli.log"
        # 1. cli.log 없음 -> 기본 버전 상수로 폴백하며 서브프로세스를 띄우지 않음
        with mock.patch.object(ob.subprocess, "run", side_effect=AssertionError("subprocess")), \
                mock.patch.object(ob.subprocess, "Popen", side_effect=AssertionError("subprocess")):
            self.assertEqual(ob._agy_user_agent(tok_path), ob.AGY_USAGE_UA)
            self.assertRegex(ob.AGY_USAGE_UA, r"^antigravity/cli/\d+\.\d+\.\d+")

            # 2. cli.log에 버전 줄이 있으면 마지막 버전을 읽어 반영
            log_path.write_text(
                "I1207 07:07:46.977302 38 server.go:3069] Language server version: 1.5.25\n"
                "I1207 08:00:00.000000 38 server.go:3069] Language server version: 1.9.4\n",
                encoding="utf-8",
            )
            self.assertEqual(ob._agy_user_agent(tok_path), "antigravity/cli/1.9.4")

            # 실제 요청 헤더에 반영되는지 확인
            fake_conn, calls = self._fake_https([(200, {}, AGY_GROUPED_ANSWER)])
            with mock.patch.object(http.client, "HTTPSConnection", fake_conn):
                self.read(NOW)
            self.assertEqual(calls[0]["headers"].get("User-Agent"), "antigravity/cli/1.9.4")

            # 3. 깨진 문자열은 기본 상수로 폴백
            log_path.write_text("Language server version: not-a-version\n", encoding="utf-8")
            self.assertEqual(ob._agy_user_agent(tok_path), ob.AGY_USAGE_UA)

            # 4. 심볼릭 링크 로그는 거부하고 기본 상수로 폴백
            real_log = self.home / "real.log"
            real_log.write_text("Language server version: 9.9.9\n", encoding="utf-8")
            log_path.unlink()
            log_path.symlink_to(real_log)
            self.assertEqual(ob._agy_user_agent(tok_path), ob.AGY_USAGE_UA)

    def test_agy_live_windows_handles_string_fractions_quota_buckets_and_malformed_groups(self):
        body = {
            "groups": [
                "not-a-dict",
                {"quota_buckets": [{"id": "gemini-5h", "remaining_fraction": "0.75", "resets_at": "2026-12-01T21:00:00Z"}]},
                {"quotaBuckets": {"gemini-weekly": {"used_percent": "42.5"}}},
            ],
            "quota_buckets": [
                {"name": "3p-5h", "remainingFraction": True},
                {"bucket_id": "3p-weekly", "usedPercent": "12.3"},
            ],
        }
        windows = ob._agy_live_windows(body)
        by_id = {w["id"]: w for w in windows}
        self.assertEqual(by_id["5h"], {"id": "5h", "label": "5h", "used_percent": 25.0, "resets_at": 1796158800.0})
        self.assertEqual(by_id["week"], {"id": "week", "label": "Weekly", "used_percent": 42.5})
        self.assertNotIn("3p-5h", by_id)
        self.assertEqual(by_id["3p-week"], {"id": "3p-week", "label": "Other Weekly", "scope": "Other models", "used_percent": 12.3})

    def test_agy_keyring_and_jwt_fallback_account_without_token_leak(self):
        self.write_agy_token(keyring=True, id_token_email=None, jwt_email="jwt-fallback@example.com")
        fake_conn, _ = self._fake_https([(200, {}, AGY_ANSWER)])
        with mock.patch.object(http.client, "HTTPSConnection", fake_conn):
            p = self.read(NOW)["agy"]
        self.assertEqual(p["account"], "jwt-fallback@example.com")
        dumped = json.dumps(p)
        for secret in (AGY_SECRET, AGY_REFRESH, AGY_CLIENT_SECRET):
            self.assertNotIn(secret, dumped)

    def test_agy_fallback_host_and_429_retry_after_backoff(self):
        self.write_agy_token()
        # 1차: daily-cloudcode-pa 503 -> cloudcode-pa 폴백 200 성공
        fake_conn, calls = self._fake_https([(503, {}, {"error": "unavailable"}), (200, {}, AGY_ANSWER)])
        with mock.patch.object(http.client, "HTTPSConnection", fake_conn):
            p = self.read(NOW)["agy"]
        self.assertEqual([c["host"] for c in calls], ["daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com"])
        self.assertEqual(p["checked_at"], NOW)

        # 2차: 429 Retry-After=120 -> 폴백 없이 즉시 백오프, 119초 뒤 refresh=True도 차단, 121초 뒤 재조회
        calls.clear()
        fake_429, calls_429 = self._fake_https([(429, {"Retry-After": "120"}, {"error": "rate limit"}), (200, {}, AGY_ANSWER)])
        with mock.patch.object(http.client, "HTTPSConnection", fake_429):
            p_err = self.read(NOW + 400)["agy"]
            self.assertEqual(len(calls_429), 1)
            self.assertTrue(p_err.get("problem"))
            self.assertEqual(len(p_err["windows"]), 4)
            # Retry-After(120s) 이내 refresh=True도 백오프 준수
            self.read(NOW + 500, refresh=True)
            self.assertEqual(len(calls_429), 1)
            # 120s 경과 후 정상 복구
            p_ok = self.read(NOW + 521, refresh=True)["agy"]
            self.assertEqual(len(calls_429), 2)
            self.assertNotIn("problem", p_ok)

    def test_agy_refresh_respects_30s_cooldown_and_keeps_checked_at(self):
        self.write_agy_token()
        fake_conn, calls = self._fake_https([(200, {}, AGY_ANSWER), (200, {}, AGY_ANSWER)])
        with mock.patch.object(http.client, "HTTPSConnection", fake_conn):
            p1 = self.read(NOW)["agy"]
            self.assertEqual(len(calls), 1)
            self.assertEqual(p1["checked_at"], NOW)
            # 5분(300s) 이내 & 30s 미만 refresh=True -> 캐시 반환, checked_at 유지
            p2 = self.read(NOW + 29, refresh=True)["agy"]
            self.assertEqual(len(calls), 1)
            self.assertEqual(p2["checked_at"], NOW)
            # 5분(300s) 이내 & 30s 이상 refresh=True -> 재조회, checked_at 갱신
            p3 = self.read(NOW + 30, refresh=True)["agy"]
            self.assertEqual(len(calls), 2)
            self.assertEqual(p3["checked_at"], NOW + 30)

    def test_agy_off_by_default_zero_network(self):
        self.write_agy_token()
        with mock.patch.dict(os.environ, {ob.USAGE_ONLINE_ENV: ""}), \
                mock.patch.object(http.client, "HTTPSConnection", side_effect=AssertionError("network")):
            self.assertEqual(self.read(NOW), {})

    def test_agy_rejects_symlink_and_oversized_token_and_preserves_cache_on_401_and_expiry(self):
        # 1. 심볼릭 링크 토큰 파일 거부
        real_tok = self.home / "real-token"
        real_tok.write_text('{"token":{"access_token":"x","expiry":"2026-12-05T00:00:00Z"}}', encoding="utf-8")
        agy_dir = self.home / ".gemini" / "antigravity-cli"
        agy_dir.mkdir(parents=True, exist_ok=True)
        tok_path = agy_dir / "antigravity-oauth-token"
        tok_path.symlink_to(real_tok)
        with mock.patch.object(http.client, "HTTPSConnection", side_effect=AssertionError("symlink read")):
            self.assertEqual(self.read(NOW), {})

        # 2. 64KB 상한 초과 파일 거부
        tok_path.unlink()
        tok_path.write_text('{"token":{"access_token":"' + ("a" * (65 * 1024)) + '"}}', encoding="utf-8")
        with mock.patch.object(http.client, "HTTPSConnection", side_effect=AssertionError("oversized read")):
            self.assertEqual(self.read(NOW + 100), {})

        # 3. 정상 수집 후 401(폴백 금지) 및 만료 시 마지막 정상 windows 유지 + problem 표시
        ob._agy_live_cache.clear()
        self.write_agy_token()
        fake_ok, _ = self._fake_https([(200, {}, AGY_ANSWER)])
        with mock.patch.object(http.client, "HTTPSConnection", fake_ok):
            p_ok = self.read(NOW)["agy"]
        self.assertEqual(len(p_ok["windows"]), 4)

        fake_401, calls_401 = self._fake_https([(401, {}, {"error": "unauthorized"})])
        with mock.patch.object(http.client, "HTTPSConnection", fake_401):
            p_401 = self.read(NOW + 400)["agy"]
        self.assertEqual(len(calls_401), 1)  # 401은 폴백 호스트 재시도 안 함
        self.assertEqual(p_401["problem"], "auth_failed")
        self.assertEqual(len(p_401["windows"]), 4)

        # 4. 만료된 토큰일 때 네트워크 호출 없이 problem="token_expired" 및 기존 windows 유지
        self.write_agy_token(expiry="2026-11-01T00:00:00Z")
        with mock.patch.object(http.client, "HTTPSConnection", side_effect=AssertionError("expired sent")):
            p_exp = self.read(NOW + 500)["agy"]
        self.assertEqual(p_exp["problem"], "token_expired")
        self.assertEqual(len(p_exp["windows"]), 4)

    def test_op_usage_read_forwards_refresh_flag(self):
        import asyncio
        bridge = ob.Bridge(token="test-token", hermes_home=self.home)
        with mock.patch.object(ob, "read_usage", return_value={"providers": []}) as ru:
            asyncio.run(bridge.op_usage_read({"refresh": True}))
            asyncio.run(bridge.op_usage_read({}))
        self.assertEqual(ru.call_args_list, [mock.call(hermes_home=bridge.home, sources=None, refresh=True),
                                             mock.call(hermes_home=bridge.home, sources=None, refresh=False)])

    def test_live_get_rejects_control_char_tokens_and_oversized_responses(self):
        # 1. 개행/공백이 섞인 토큰은 http.client에 도달하기 전에 차단되어야 한다
        for bad_tok in ("tok\r\nX-Inject: 1", "tok with space", "tok\x00null", ""):
            with mock.patch.object(http.client, "HTTPSConnection", side_effect=AssertionError("bad token reached network")):
                with self.assertRaises(ValueError):
                    ob._claude_live_get(bad_tok)
                with self.assertRaises(ValueError):
                    ob._agy_live_get(bad_tok)

        # 2. USAGE_LIVE_MAX를 넘는 유효 JSON 응답도 명확히 거부되어야 한다
        oversized = (b'{"five_hour":{"utilization":10},"pad":"' + b"a" * ob.USAGE_LIVE_MAX + b'"}')
        class BigResp:
            status = 200
            def getheader(self, _n, d=None): return d
            def read(self, n=-1): return oversized[:n] if n >= 0 else oversized
        class BigConn:
            def __init__(self, *_a, **_kw): pass
            def request(self, *_a, **_kw): pass
            def getresponse(self): return BigResp()
            def close(self): pass
        with mock.patch.object(http.client, "HTTPSConnection", BigConn):
            with self.assertRaisesRegex(ValueError, "too large"):
                ob._claude_live_get("valid-token")
            with self.assertRaisesRegex(ValueError, "too large"):
                ob._agy_live_get("valid-token")

    def test_claude_live_ignores_non_finite_utilization_and_bool_expiry(self):
        body = {
            "five_hour": {"utilization": float("nan")},
            "seven_day": {"utilization": float("inf")},
            "limits": [
                {"kind": "weekly_scoped", "scope": "fable", "percent": float("nan")},
                {"kind": "weekly_scoped", "scope": "okmodel", "percent": 25.0},
            ],
        }
        windows = ob._claude_live_windows(body)
        self.assertEqual(windows, [{"label": "Weekly (okmodel)", "used_percent": 25.0, "model": "okmodel"}])

        # expiresAt이 boolean(True)이면 만료(1ms)로 오판하지 않아야 한다
        cfg = self.home / ".claude"
        cfg.mkdir(parents=True, exist_ok=True)
        (cfg / ".credentials.json").write_text(
            json.dumps({"claudeAiOauth": {"accessToken": "valid-tok", "expiresAt": True}}),
            encoding="utf-8",
        )
        fake_conn, calls = self._fake_https([(200, {}, {"five_hour": {"utilization": 12.0}})])
        with mock.patch.object(http.client, "HTTPSConnection", fake_conn):
            got = ob._claude_live(cfg, NOW)
        self.assertIsNotNone(got)
        self.assertEqual(len(calls), 1)


class OffByDefaultAndAgySources(unittest.TestCase):
    """Rule 89 in this repo: without OMHER_USAGE_ONLINE=1 (the desktop app never sets it) no token file is opened and
    no connection is made, by any of usage.read's and accounts.list's paths; the `local` source keeps Antigravity off
    the network; an Antigravity live answer takes the place of `agy usage --json`, which then is not run."""

    AGY_CLI = {"status": "SUCCESS", "command": {"data": {"groups": [
        {"name": "Gemini", "buckets": [{"window": "5h", "remaining_fraction": 0.5}]}]}}}

    def setUp(self):
        ob._claude_live_cache.clear()
        ob._agy_live_cache.clear()
        ob._CLI_USAGE_CACHE.clear()
        self.addCleanup(ob._claude_live_cache.clear)
        self.addCleanup(ob._agy_live_cache.clear)
        self.addCleanup(ob._CLI_USAGE_CACHE.clear)
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.home = Path(d.name)
        (self.home / ".claude").mkdir()
        (self.home / ".claude" / ".credentials.json").write_text(json.dumps({"claudeAiOauth": {
            "accessToken": SECRET, "expiresAt": (NOW + 3600) * 1000, "subscriptionType": "max"}}))
        acct = self.home / ".omher" / "accounts" / "claude" / "work"
        acct.mkdir(parents=True)
        (acct / ".credentials.json").write_text(json.dumps({"claudeAiOauth": {"accessToken": "tok-work"}}))
        agy = self.home / ".gemini" / "antigravity-cli"
        agy.mkdir(parents=True)
        (agy / "antigravity-oauth-token").write_text(json.dumps(
            {"token": {"access_token": AGY_SECRET, "expiry": "2026-12-05T00:00:00Z"}}))

    def test_off_opens_no_token_file_and_no_connection(self):
        import asyncio
        for value in (None, "", "0", "true", "yes"):
            env = {k: v for k, v in os.environ.items() if k != ob.USAGE_ONLINE_ENV}
            if value is not None:
                env[ob.USAGE_ONLINE_ENV] = value
            with mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch.object(ob, "_read_bounded_nofollow", side_effect=AssertionError("token file opened")), \
                    mock.patch.object(http.client, "HTTPSConnection", side_effect=AssertionError("network")):
                usage = ob.read_usage(self.home, now=NOW, which=lambda _: None, refresh=True)
                accounts = ob.read_accounts(self.home, now=NOW, which=lambda _: None)
                bridge = ob.Bridge(token="test-token", hermes_home=self.home / ".hermes")
                with mock.patch.object(ob.Path, "home", return_value=self.home), \
                        mock.patch.object(ob.shutil, "which", return_value=None):
                    asyncio.run(bridge.op_usage_read({"refresh": True}))
            self.assertEqual(usage["providers"], [], value)
            self.assertNotIn(SECRET, json.dumps([usage, accounts]))

    def test_the_local_source_keeps_antigravity_off_the_network(self):
        with mock.patch.dict(os.environ, {ob.USAGE_ONLINE_ENV: "1", "ANTIGRAVITY_APP_DATA_DIR": ""}), \
                mock.patch.object(ob, "_agy_live_get", side_effect=AssertionError("asked")), \
                mock.patch.object(ob, "_claude_live_get", return_value={"five_hour": {"utilization": 10.0}}):
            r = ob.read_usage(self.home, now=NOW, which=lambda _: None, sources={"agy": "local"})
        self.assertEqual([p["id"] for p in r["providers"]], ["claude"])

    def test_an_antigravity_live_answer_replaces_the_agy_cli_run(self):
        runs: list[list[str]] = []

        def run_cli(exe, args):
            runs.append(list(args))
            return self.AGY_CLI

        on_path = lambda c: "/bin/agy" if c == "agy" else None  # noqa: E731
        body = {"buckets": [{"bucketId": "gemini-weekly", "remainingFraction": 0.25, "resetTime": "2026-12-06T00:00:00Z"}]}
        with mock.patch.dict(os.environ, {ob.USAGE_ONLINE_ENV: "1", "ANTIGRAVITY_APP_DATA_DIR": ""}), \
                mock.patch.object(ob, "_claude_live_get", return_value={}), \
                mock.patch.object(ob, "_agy_live_get", return_value=body):
            live = {p["id"]: p for p in ob.read_usage(self.home, now=NOW, which=on_path, run_cli=run_cli,
                                                      with_accounts=False, with_api=False)["providers"]}
        self.assertEqual(runs, [])
        self.assertEqual(live["agy"]["windows"], [
            {"id": "week", "label": "Weekly", "used_percent": 75.0, "resets_at": 1796515200.0}])
        # with no live answer (here: switched off) the agy CLI reading of rule 17 is used as before
        with mock.patch.dict(os.environ, {ob.USAGE_ONLINE_ENV: ""}):
            cli = {p["id"]: p for p in ob.read_usage(self.home, now=NOW, which=on_path, run_cli=run_cli,
                                                     with_accounts=False, with_api=False)["providers"]}
        self.assertEqual(runs, [["usage", "--json"]])
        self.assertEqual(cli["agy"]["source"], "cli")
        self.assertEqual(cli["agy"]["windows"][0]["used_percent"], 50.0)


if __name__ == "__main__":
    unittest.main()
