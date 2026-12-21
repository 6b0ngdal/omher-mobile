# Which agent ran a task?

A model name tells you what generated text. It doesn't tell you which program ran the task. For example, a Hermes child using a Claude model is not necessarily a Claude Code session.

## Resolve the label

Use `harnessOf` in `src/harness/registry.ts` rather than matching display text. It returns `harness`, `modelMark` and `by`. Keep the model mark separate from the executor label.

1. Read the recorded session `kind`. A recognized non-Hermes kind takes precedence. An unknown nonempty kind returns `generic`; a Hermes kind allows more specific evidence below.
2. Check `executor`, such as the owner of an exported fanout unit. Use the registry's aliases. An unknown explicit executor stays generic even if the model is familiar.
3. If an `acpCommand` was recorded, resolve it through the same registry. An unrecognized command returns `generic` with `by: "acp"`. Don't infer a command from a prompt or provider.
4. With only Hermes kind, model or provider evidence, the fallback is `hermes` with `by: "model"`. With no evidence, show the generic agent label.

## Investigate a mismatch

Start with the selected bot, run and node. `runs.node_session` is a read operation outside the generated [bridge API](api.md) tables. Compare the returned session kind with the executor and the selected node. Distinguish an assignment from recorded execution: the presence of a fanout owner doesn't prove a child finished.

If the session is missing, show that it is unavailable. Never attach a neighboring session by model name alone. Keep prompts, tool inputs and local paths out of reports. Reproduce identity issues with synthetic facts rather than a copied transcript.

## Change the registry

Add a case to `src/harness/registry.test.ts` for the expected label and a conflicting or unknown input. Run `pnpm exec vitest run src/harness/registry.test.ts` in the source checkout. Check `HarnessMark.tsx` and `AgentChat.tsx` for neutral fallback and readable names. Only use artwork cleared for redistribution.

[Back to Bongdal Pocket](../../README.md)
