"""OmO (`mass ulw`) multi-wave DAG, live task logs, handoffs, prompts, and security boundary tests."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import omher_bridge as ob  # noqa: E402

SECRET = "sk-" + "liveTokenSecret987654321"
SID_DAG = "01a23800-1111-4222-8333-444444444444"
SID_SOLO = "01a23900-1111-4222-8333-555555555555"
DAG_ID_1 = "dag_11111111-2222-4333-8444-555555555555"
DAG_ID_2 = "dag_22222222-3333-4444-8555-666666666666"


def _write_json(path: Path, data: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    return path


class OmoDagTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.omo_home = self.root / "omo-home"
        self.senpi = self.omo_home / "agent" / "projects" / "proj-omo-dag" / "senpi-task"
        (self.senpi / "tasks").mkdir(parents=True)
        (self.senpi / "dag" / "runs").mkdir(parents=True)
        (self.senpi / "dag" / "results" / DAG_ID_1).mkdir(parents=True)
        (self.senpi / "logs").mkdir(parents=True)
        (self.senpi / "children" / "st_run01").mkdir(parents=True)
        self.homes = {
            "omo": self.omo_home,
            "claude": self.root / "no-claude",
            "codex": self.root / "no-codex",
            "omh": self.root / "no-omh",
            "agy": self.root / "no-agy",
            "pi": self.root / "no-pi",
            "omp": self.root / "no-omp",
            "grok": self.root / "no-grok",
        }
        self.cwd = str(self.root / "workspace")
        Path(self.cwd).mkdir(parents=True, exist_ok=True)
        self.now = 1_800_005_000.0

    def tearDown(self):
        self._tmp.cleanup()

    def _seed_dag_run(self):
        long_prompt = f"Analyze with token {SECRET} " + ("x" * 4200)
        long_handoff = f"## Findings\nUsed secret {SECRET}\nOpened https://github.com/acme/demo/pull/42\n" + ("y" * 8500)
        (self.senpi / "dag" / "results" / DAG_ID_1 / "n-done.txt").write_text(long_handoff, encoding="utf-8")

        _write_json(
            self.senpi / "dag" / "runs" / f"{DAG_ID_1}.json",
            {
                "schemaVersion": 1,
                "runId": DAG_ID_1,
                "name": "다계층 품질 검증 파이프라인",
                "rootSessionId": SID_DAG,
                "status": "running",
                "createdAt": "2027-01-17T09:10:00Z",
                "startedAt": "2027-01-17T09:10:01Z",
                "updatedAt": "2027-01-17T09:15:00Z",
                "waves": [
                    {"index": 0, "nodeIds": ["n-done", "n-retry"]},
                    {"index": 1, "nodeIds": ["n-run"]},
                    {"index": 2, "nodeIds": ["n-wait"]},
                ],
                "edges": [
                    {"from": "n-done", "to": "n-run"},
                    {"from": "n-retry", "to": "n-run"},
                    {"from": "n-run", "to": "n-wait"},
                ],
                "nodes": [
                    {
                        "id": "n-done",
                        "label": "선행 조사 완료",
                        "prompt": long_prompt,
                        "route": {"kind": "category", "category": "quick"},
                        "dependsOn": [],
                        "state": "completed",
                        "attempt": 1,
                        "taskId": "st_done01",
                        "createdAt": "2027-01-17T09:10:00Z",
                        "startedAt": "2027-01-17T09:10:01Z",
                        "completedAt": "2027-01-17T09:12:00Z",
                        "resultArtifact": {"relativePath": f"dag/results/{DAG_ID_1}/n-done.txt"},
                        "output": "단독 output 백업 요약",
                        "runStats": {"total_tokens": 12345},
                    },
                    {
                        "id": "n-retry",
                        "label": "재시도 검증",
                        "prompt": "Verify retry flow",
                        "route": {"kind": "category", "category": "unspecified-high"},
                        "dependsOn": [],
                        "state": "running",
                        "attempt": 2,
                        "execAttempt": 1,
                        "taskId": "st_retry2",
                        "createdAt": "2027-01-17T09:10:00Z",
                        "startedAt": "2027-01-17T09:13:00Z",
                    },
                    {
                        "id": "n-run",
                        "label": "핵심 구현 단계",
                        "prompt": "Implement feature",
                        "route": {"kind": "category", "category": "deep"},
                        # dependsOn intentionally empty to test edges fallback
                        "dependsOn": [],
                        "state": "running",
                        "attempt": 1,
                        "taskId": "st_run01",
                        "createdAt": "2027-01-17T09:12:05Z",
                        "startedAt": "2027-01-17T09:12:10Z",
                    },
                    {
                        "id": "n-wait",
                        "label": "최종 마무리",
                        "prompt": "Wait for implementation",
                        "route": {"kind": "category", "category": "writing"},
                        "dependsOn": ["n-run"],
                        "state": "pending",
                    },
                ],
            },
        )

        # Tasks linked to DAG
        _write_json(
            self.senpi / "tasks" / "st_done01.json",
            {
                "task_id": "st_done01",
                "status": "completed",
                "root_session_id": SID_DAG,
                "name": "n-done",
                "task_summary": "선행 조사 완료",
                "category": "quick",
                "requested_model": {"provider": "anthropic", "model_id": "claude-haiku-5-5", "variant": "low"},
                "resolved_model": {"provider": "anthropic-subscription", "model_id": "claude-haiku-5-5", "variant": "medium"},
                "spawn_spec": {"cwd": self.cwd, "prompt": long_prompt},
                "owner": {"kind": "dag", "runId": DAG_ID_1, "nodeId": "n-done", "execAttempt": 0},
                "created_at": "2027-01-17T09:10:00Z",
                "started_at": "2027-01-17T09:10:01Z",
                "terminal_at": "2027-01-17T09:12:00Z",
                "updated_at": "2027-01-17T09:12:00Z",
                "final_response": f"완료 보고: token {SECRET}",
                "run_stats": {"total_tokens": 12345},
            },
        )
        _write_json(
            self.senpi / "tasks" / "st_retry1.json",
            {
                "task_id": "st_retry1",
                "status": "error",
                "root_session_id": SID_DAG,
                "name": "n-retry",
                "task_summary": "재시도 검증",
                "category": "unspecified-high",
                "resolved_model": {"provider": "openai", "model_id": "gpt-6.1", "variant": "high"},
                "spawn_spec": {"cwd": self.cwd},
                "owner": {"kind": "dag", "runId": DAG_ID_1, "nodeId": "n-retry", "execAttempt": 0},
                "error_message": f"Invalid native tool call event order {SECRET}",
                "created_at": "2027-01-17T09:10:01Z",
                "started_at": "2027-01-17T09:10:02Z",
                "terminal_at": "2027-01-17T09:12:30Z",
                "updated_at": "2027-01-17T09:12:30Z",
                "run_stats": {"total_tokens": 500},
            },
        )
        _write_json(
            self.senpi / "tasks" / "st_retry2.json",
            {
                "task_id": "st_retry2",
                "status": "running",
                "root_session_id": SID_DAG,
                "name": "n-retry",
                "task_summary": "재시도 검증",
                "category": "unspecified-high",
                "resolved_model": {"provider": "openai", "model_id": "gpt-6.1", "variant": "xhigh"},
                "spawn_spec": {"cwd": self.cwd},
                "owner": {"kind": "dag", "runId": DAG_ID_1, "nodeId": "n-retry", "execAttempt": 1},
                "created_at": "2027-01-17T09:12:59Z",
                "started_at": "2027-01-17T09:13:00Z",
                "updated_at": "2027-01-17T09:15:00Z",
            },
        )
        # Task whose updated_at is old (> CLI_STALE), but log mtime is fresh -> must stay running!
        _write_json(
            self.senpi / "tasks" / "st_run01.json",
            {
                "task_id": "st_run01",
                "status": "running",
                "root_session_id": SID_DAG,
                "name": "n-run",
                "task_summary": "핵심 구현 단계",
                "category": "deep",
                "requested_model": {"provider": "anthropic", "model_id": "claude-opus-5-5", "variant": "high"},
                "spawn_spec": {"cwd": self.cwd},
                "owner": {"kind": "dag", "runId": DAG_ID_1, "nodeId": "n-run", "execAttempt": 0},
                "created_at": "2026-01-01T00:00:00Z",
                "started_at": "2026-01-01T00:00:01Z",
                "updated_at": "2026-01-01T00:00:02Z",
            },
        )

        # Live log for st_run01
        log_run = self.senpi / "logs" / "st_run01.jsonl"
        log_run.write_text(
            "\n".join([
                json.dumps({"type": "tool_execution", "payload": {"tool": "read_file", "is_error": False}}),
                json.dumps({"type": "assistant_message", "payload": {"text": f"현재 테스트 스위트 검증 중 {SECRET}"}}),
            ]) + "\n",
            encoding="utf-8",
        )
        os.utime(log_run, (self.now - 10, self.now - 10))

        # Live log for st_retry2 ending in tool_execution
        log_retry = self.senpi / "logs" / "st_retry2.jsonl"
        log_retry.write_text(
            json.dumps({"type": "tool_execution", "payload": {"tool": "bash", "is_error": False}}) + "\n",
            encoding="utf-8",
        )
        os.utime(log_retry, (self.now - 5, self.now - 5))

        # Children transcript (MUST NEVER BE READ)
        child_file = self.senpi / "children" / "st_run01" / "transcript.jsonl"
        child_file.write_text('{"secret_child":"SHOULD_NEVER_APPEAR"}\n', encoding="utf-8")
        os.utime(child_file, (1_700_000_000, 1_700_000_000))

    def test_dag_layers_waiting_retries_meta_live_logs_and_handoffs(self):
        self._seed_dag_run()
        cli = ob.CliRuns(self.homes, clock=lambda: self.now)
        listed = cli.list("omo", self.cwd, 0.0)["runs"]
        dag_runs = [r for r in listed if r["id"] == f"omo:{SID_DAG}/{DAG_ID_1}"]
        self.assertEqual(len(dag_runs), 1)
        summary = dag_runs[0]
        self.assertEqual(summary["kind"], "dag")
        self.assertEqual(summary["title"], "다계층 품질 검증 파이프라인")
        self.assertEqual(summary["cwd"], self.cwd)
        self.assertEqual(summary["state"], "running")

        detail = cli.get(f"omo:{SID_DAG}/{DAG_ID_1}")
        run = detail["run"]
        handoffs = detail["handoffs"]
        by_id = {n["id"]: n for n in run["nodes"]}

        # Multi-wave layers and edges backup
        self.assertEqual(by_id["n-done"]["layer"], 0)
        self.assertEqual(by_id["n-retry"]["layer"], 0)
        self.assertEqual(by_id["n-run"]["layer"], 1)
        self.assertEqual(set(by_id["n-run"]["deps"]), {"n-done", "n-retry"})
        self.assertEqual(by_id["n-wait"]["layer"], 2)
        self.assertEqual(by_id["n-wait"]["deps"], ["n-run"])

        # Pending state mapped to "waiting" with empty attempts
        self.assertEqual(by_id["n-wait"]["state"], "waiting")
        self.assertEqual(by_id["n-wait"]["attempts"], [])

        # Multi-attempt restoration with error_message -> reason (masked)
        self.assertEqual(len(by_id["n-retry"]["attempts"]), 2)
        self.assertEqual(by_id["n-retry"]["attempts"][0]["outcome"], "failed")
        self.assertIn("Invalid native tool call event order", by_id["n-retry"]["attempts"][0]["reason"])
        self.assertNotIn(SECRET, by_id["n-retry"]["attempts"][0]["reason"])
        self.assertEqual(by_id["n-retry"]["attempts"][1]["outcome"], "open")
        self.assertEqual(by_id["n-retry"]["effort"], "xhigh")

        # Category, effort, tokens, masked & bounded prompt
        self.assertEqual(by_id["n-done"]["category"], "quick")
        self.assertEqual(by_id["n-done"]["effort"], "medium")
        self.assertEqual(by_id["n-done"]["tokens"], 12345)
        self.assertNotIn(SECRET, by_id["n-done"]["prompt"])
        self.assertIn(ob.SECRET_MASK, by_id["n-done"]["prompt"])
        self.assertLessEqual(len(by_id["n-done"]["prompt"]), 4000)

        # Live log activity & mtime preventing false stale
        self.assertEqual(by_id["n-run"]["state"], "running")
        self.assertIn("현재 테스트 스위트 검증 중", by_id["n-run"]["activity"])
        self.assertNotIn(SECRET, by_id["n-run"]["activity"])
        self.assertIn("bash", by_id["n-retry"]["activity"])

        # Handoff (<= 8000 chars, masked) and PR attached
        self.assertIn("n-done", handoffs)
        self.assertLessEqual(len(handoffs["n-done"]), ob.HANDOFF_MAX)
        self.assertNotIn(SECRET, handoffs["n-done"])
        self.assertIn(ob.SECRET_MASK, handoffs["n-done"])
        self.assertEqual(by_id["n-done"]["pr"]["number"], 42)
        self.assertEqual(by_id["n-done"]["pr"]["repo"], "acme/demo")

        # Children transcript never read
        child_file = self.senpi / "children" / "st_run01" / "transcript.jsonl"
        self.assertEqual(int(child_file.stat().st_mtime), 1_700_000_000)
        self.assertNotIn("SHOULD_NEVER_APPEAR", json.dumps(detail))

    def test_get_rescans_even_on_cache_hit_and_supports_multiple_dags(self):
        self._seed_dag_run()
        # Second DAG in same session
        _write_json(
            self.senpi / "dag" / "runs" / f"{DAG_ID_2}.json",
            {
                "runId": DAG_ID_2,
                "name": "두 번째 DAG 계획",
                "rootSessionId": SID_DAG,
                "status": "completed",
                "createdAt": "2027-01-17T09:20:00Z",
                "startedAt": "2027-01-17T09:20:01Z",
                "completedAt": "2027-01-17T09:22:00Z",
                "updatedAt": "2027-01-17T09:22:00Z",
                "waves": [{"index": 0, "nodeIds": ["n-two"]}],
                "edges": [],
                "nodes": [
                    {
                        "id": "n-two",
                        "label": "단독 노드",
                        "dependsOn": [],
                        "state": "completed",
                        "output": f"인계 본문 폴백 {SECRET}",
                        "createdAt": "2027-01-17T09:20:00Z",
                        "startedAt": "2027-01-17T09:20:01Z",
                        "completedAt": "2027-01-17T09:22:00Z",
                    }
                ],
            },
        )
        cli = ob.CliRuns(self.homes, clock=lambda: self.now)
        listed = cli.list("omo", self.cwd, 0.0)["runs"]
        ids = {r["id"] for r in listed}
        self.assertIn(f"omo:{SID_DAG}/{DAG_ID_1}", ids)
        self.assertIn(f"omo:{SID_DAG}/{DAG_ID_2}", ids)

        # Fallback handoff from node output when dag/results file is absent
        d2 = cli.get(f"omo:{SID_DAG}/{DAG_ID_2}")
        self.assertIn("n-two", d2["handoffs"])
        self.assertIn("인계 본문 폴백", d2["handoffs"]["n-two"])
        self.assertNotIn(SECRET, d2["handoffs"]["n-two"])

        # Update log on disk after initial list -> get() must rescan and return latest activity
        log_run = self.senpi / "logs" / "st_run01.jsonl"
        log_run.write_text(
            json.dumps({"type": "assistant_message", "payload": {"text": "새로운 최신 진행 상태"}}) + "\n",
            encoding="utf-8",
        )
        os.utime(log_run, (self.now - 1, self.now - 1))
        d1_updated = cli.get(f"omo:{SID_DAG}/{DAG_ID_1}")
        by_id = {n["id"]: n for n in d1_updated["run"]["nodes"]}
        self.assertIn("새로운 최신 진행 상태", by_id["n-run"]["activity"])

    def test_standalone_tasks_keep_session_run_compatibility_with_enriched_fields(self):
        _write_json(
            self.senpi / "tasks" / "st_solo01.json",
            {
                "task_id": "st_solo01",
                "status": "pending",
                "root_session_id": SID_SOLO,
                "name": "solo-wait",
                "task_summary": "대기 중인 단독 작업",
                "category": "writing",
                "requested_model": {"provider": "anthropic", "model_id": "claude-sonnet-5-5", "variant": "medium"},
                "spawn_spec": {"cwd": self.cwd, "prompt": f"Solo prompt {SECRET}"},
                "created_at": "2027-01-17T10:00:00Z",
                "updated_at": "2027-01-17T10:00:00Z",
            },
        )
        _write_json(
            self.senpi / "tasks" / "st_solo02.json",
            {
                "task_id": "st_solo02",
                "status": "error",
                "root_session_id": SID_SOLO,
                "name": "solo-err",
                "task_summary": "실패한 단독 작업",
                "category": "deep",
                "resolved_model": {"provider": "openai", "model_id": "gpt-6.1", "variant": "high"},
                "spawn_spec": {"cwd": self.cwd, "prompt": "Check error"},
                "error_message": f"Upstream timeout {SECRET}",
                "created_at": "2027-01-17T10:01:00Z",
                "started_at": "2027-01-17T10:01:01Z",
                "terminal_at": "2027-01-17T10:02:00Z",
                "updated_at": "2027-01-17T10:02:00Z",
                "run_stats": {"total_tokens": 777},
            },
        )
        cli = ob.CliRuns(self.homes, clock=lambda: self.now)
        listed = cli.list("omo", self.cwd, 0.0)["runs"]
        self.assertEqual([r["id"] for r in listed], [f"omo:{SID_SOLO}"])
        self.assertEqual(listed[0]["kind"], "session")
        run = cli.get(f"omo:{SID_SOLO}")["run"]
        by_id = {n["id"]: n for n in run["nodes"]}
        self.assertEqual(by_id["st_solo01"]["state"], "waiting")
        self.assertEqual(by_id["st_solo01"]["attempts"], [])
        self.assertEqual(by_id["st_solo01"]["category"], "writing")
        self.assertEqual(by_id["st_solo01"]["effort"], "medium")
        self.assertIn(ob.SECRET_MASK, by_id["st_solo01"]["prompt"])
        self.assertEqual(by_id["st_solo02"]["state"], "failed")
        self.assertEqual(by_id["st_solo02"]["tokens"], 777)
        self.assertEqual(by_id["st_solo02"]["effort"], "high")
        self.assertIn("Upstream timeout", by_id["st_solo02"]["attempts"][0]["reason"])
        self.assertNotIn(SECRET, by_id["st_solo02"]["attempts"][0]["reason"])

    def test_security_rejects_symlinks_and_path_traversal(self):
        outside = self.root / "outside.txt"
        outside.write_text("TOP_SECRET_OUTSIDE_FILE", encoding="utf-8")
        outside_json = self.root / "outside.json"
        outside_json.write_text(json.dumps({
            "runId": "dag_evil",
            "name": "Evil",
            "rootSessionId": SID_DAG,
            "status": "completed",
            "nodes": [{"id": "evil", "label": "evil", "state": "completed"}],
        }), encoding="utf-8")

        (self.senpi / "dag" / "runs" / "dag_symlink.json").symlink_to(outside_json)
        (self.senpi / "dag" / "results" / DAG_ID_1 / "n-link.txt").symlink_to(outside)
        (self.senpi / "logs" / "st_link.jsonl").symlink_to(outside)

        _write_json(
            self.senpi / "dag" / "runs" / f"{DAG_ID_1}.json",
            {
                "runId": DAG_ID_1,
                "name": "보안 경계 확인",
                "rootSessionId": SID_DAG,
                "status": "completed",
                "nodes": [
                    {
                        "id": "n-link",
                        "label": "심볼릭 결과",
                        "state": "completed",
                        "taskId": "st_link",
                        "resultArtifact": {"relativePath": "../../outside.txt"},
                    },
                    {
                        "id": "../escape",
                        "label": "경로 탈출",
                        "state": "completed",
                    },
                ],
            },
        )
        cli = ob.CliRuns(self.homes, clock=lambda: self.now)
        listed = cli.list("omo", self.cwd, 0.0)["runs"]
        self.assertEqual([r["id"] for r in listed], [f"omo:{SID_DAG}/{DAG_ID_1}"])
        detail = cli.get(f"omo:{SID_DAG}/{DAG_ID_1}")
        self.assertNotIn("TOP_SECRET_OUTSIDE_FILE", json.dumps(detail))
        self.assertNotIn("n-link", detail["handoffs"])


if __name__ == "__main__":
    unittest.main()
