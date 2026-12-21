import { auditReference } from "../reference.mjs";

export function run(ctx) {
  if (ctx.mode !== "fixture") return { status: "unverified", checks: 1 };
  return auditReference(ctx);
}
