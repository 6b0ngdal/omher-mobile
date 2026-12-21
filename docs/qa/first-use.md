# Check a first visit and a return visit

Use this checklist to separate three questions: can someone understand the [example](../start/index.html), can the phone reach the intended host, and can a bot answer? Record each outcome separately. A local preview can answer only the first question about page behavior, not whether an unassisted person understands it.

## Prepare a safe test

- Identify the build by digest. Match the guide, illustration and host bundle to it. Check the signature against the trusted publisher key before installing anything. Use the [Linux x86_64 runbook](../omher-linux.md) and a disposable account, bot and folder.
- Obtain separate approval for device access, recruitment, paid messages and any recording. Use voluntary consent before exposure. Stop on withdrawal, risk, account mismatch or unexpected charges. Discard withdrawn observations. Do not retain identifiers, screenshots, QR data, credentials or message contents.
- Keep browser simulations separate from physical iPhone and Android checks. Record build, device class, browser version, app language and network conditions. Mark unavailable combinations **not tested**.

## Review the landing page

Follow the [phone journey](../design/phone-journey.md) at narrow and wide sizes. Check links with JavaScript off and the transcript with images unavailable. The example must remain readable without copying, signing in or playing motion. The installation hold is a stop, not an instruction to discover a different installer.

For an approved unassisted observation, show the first viewport for five seconds, hide it, then ask “What would you use this for?” and “Where would you start?” Record only whether the person identified the phone task and the host. Do not coach, replay or infer a first impression from later success.

## Verify an existing installation on a phone

| Step | Evidence to look for | Stop or recover |
| --- | --- | --- |
| Visit the agreed origin signed out | Access challenges the visitor; no app content appears | If content is exposed, stop and notify the operator. |
| Sign in privately | The correct app and expected bot appear at the exact origin | A redirect, login HTML or another healthy tunnel is not success. |
| Open **Send a first hello** | A new greeting can be reviewed with the chosen bot and cost warning | Do not send without consent or into an existing task. |
| Send once | A fresh answer appears in that same **First hello** chat | If interrupted, inspect the chat. Never replay an uncertain send. |
| Switch networks and return | The same conversation reopens; the prior answer is visible | Check host power and account before considering recovery. |
| Reopen a kept test terminal | Same folder, session identity and retained output | A reused terminal number is insufficient. Do not repeat a write. |

Repeat with Korean selected in the app, including composing and reopening text. Check the next-day return separately; a shortcut is optional. Revoke temporary access and verify cleanup after the last visit. Leave existing profiles and work intact.

## Interpret results

Report the last observed step, failures, assistance and gaps. Separate discovery, sign-in, reply and return. A missing observation is not a pass. The synthetic study in `scripts/first-run/cases/novice.mjs` has its own cohort and platform rules. It tests coded inputs, not people or released platform support. Never submit participant data to the fixture runner or claim a study verdict from this checklist.
