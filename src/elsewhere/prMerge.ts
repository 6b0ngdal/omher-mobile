import { useSyncExternalStore } from "react";
import type { OpParams, PrDetail, PrMergeResult, PrTarget, PrThreadItem } from "../lib/protocol";

const commit = /^[0-9a-f]{40}$/i;
const repository = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;

function branchName(value: string) {
  return typeof value === "string" && value.length > 0 && value.length <= 255 && !/\p{C}|\s/u.test(value);
}

export function reviewedTarget(pr: PrDetail): PrTarget | null {
  const { repo, number, url, headRefOid, baseRefName, baseRefOid } = pr;
  if (typeof repo !== "string" || !repository.test(repo) || [".", ".."].includes(repo.split("/")[1]) ||
      !Number.isSafeInteger(number) || number < 1 || number >= 10_000_000 ||
      url !== `https://github.com/${repo}/pull/${number}` ||
      typeof headRefOid !== "string" || !commit.test(headRefOid) ||
      typeof baseRefOid !== "string" || !commit.test(baseRefOid) ||
      !branchName(baseRefName) || !branchName(pr.headRefName) || typeof pr.title !== "string" ||
      !["OPEN", "MERGED", "CLOSED"].includes(pr.state) || typeof pr.isDraft !== "boolean" ||
      !Array.isArray(pr.statusCheckRollup) || pr.statusCheckRollup.length > 100 ||
      !pr.statusCheckRollup.every(check => check && typeof check.name === "string" &&
        typeof check.status === "string" && typeof check.conclusion === "string" &&
        ["pass", "fail", "pending"].includes(check.bucket) &&
        (check.run_id === null || (Number.isSafeInteger(check.run_id) && check.run_id > 0)))) return null;
  return { repo, number, head_sha: headRefOid, base_ref: baseRefName, base_sha: baseRefOid };
}

export function readableThreads(threads: PrThreadItem[]) {
  return Array.isArray(threads) && threads.every(item => item && typeof item.id === "string" &&
    typeof item.author === "string" && typeof item.path === "string" && typeof item.body === "string" &&
    (item.line === null || Number.isSafeInteger(item.line)));
}

export function sameTarget(a: PrTarget, b: PrTarget | undefined): boolean {
  return a.repo === b?.repo && a.number === b.number && a.head_sha === b.head_sha &&
    a.base_ref === b.base_ref && a.base_sha === b.base_sha;
}

type MergeRequest = OpParams<"panel.pr_merge">;
type Outcome = "sending" | "changed" | "refused" | "accepted" | "unknown";
type Attempt = { kind: Outcome; target: PrTarget };

// The details tab unmounts on navigation. Keep outstanding outcomes in this page, never in the offline queue.
const attempts = new Map<string, Attempt>();
const listeners = new Set<() => void>();

function publish(scope: string, value: Attempt | null) {
  if (value) attempts.set(scope, value);
  else attempts.delete(scope);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useMergeAttempt(scope: string) {
  return useSyncExternalStore(subscribe, () => attempts.get(scope));
}

function pending(target: PrTarget) {
  for (const attempt of attempts.values()) {
    if (attempt.kind === "sending" && attempt.target.repo.toLowerCase() === target.repo.toLowerCase() &&
        attempt.target.number === target.number) return true;
  }
  return false;
}

export function usePendingMerge(target: PrTarget) {
  return useSyncExternalStore(subscribe, () => pending(target));
}

export function clearAttempt(scope: string, attempt: Attempt) {
  if (attempt.kind !== "sending" && attempts.get(scope) === attempt) publish(scope, null);
}

function rejected(error: unknown): Outcome {
  if (typeof error !== "object" || !error) return "unknown";
  if ("sent" in error && error.sent === false) return "refused";
  if (!("code" in error)) return "unknown";
  switch (error.code) {
    case "conflict":
    case "changed":
      return "changed";
    case "bad_request":
    case "forbidden":
    case "remote_only":
    case "unavailable":
    case "not_found":
      return "refused";
    default:
      return "unknown";
  }
}

export async function submitMerge(scope: string, request: MergeRequest, submit: (r: MergeRequest) => Promise<PrMergeResult>) {
  if (attempts.has(scope) || pending(request)) return;
  const { repo, number, head_sha, base_ref, base_sha } = request;
  const target = { repo, number, head_sha, base_ref, base_sha };
  publish(scope, { kind: "sending", target });
  let kind: Outcome;
  try {
    const reply = await submit(request);
    kind = sameTarget(target, reply) && reply.method === request.method && typeof reply.merged === "boolean"
      ? "accepted" : "unknown";
  } catch (error) {
    kind = rejected(error);
  }
  publish(scope, { kind, target });
}
