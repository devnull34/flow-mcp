---
name: flow-mcp
description: Make images and video in Google Flow through the flow_* tools without overspending or paying twice. Use for any request to generate, edit, extend, continue, narrate, caption or assemble Flow clips, or when a flow_* call timed out or failed.
---

# Working with flow-mcp

The tools drive the user's own Google Flow tab. Video costs the user's credits; images, characters, narration, captions,
downloads and assembling are free.

## Setup

The server is `dist/index.js`, which a fresh clone does not have. If the tools are missing, run `npm install` and
`npm run build` in the plugin folder and restart the app. The user signs in by hand with `npm run login`; never ask for
or type their Google password. If anything is off, call `flow_doctor` and relay its `problems`.

## Every session

1. `flow_status` first. If it returns a hint or `stopped`, tell the user and stop.
2. It lists unfinished jobs and the 10 newest finished ones with short prompts; `detailed: true` gives everything.

## Before spending

1. Send the planned call with `dry_run: true`. It returns Flow's own price and settings; nothing is generated.
   `flow_edit` and `flow_continue` have no price in Flow, so they return `estimated_credits: null`: say so.
2. Tell the user the total and get their OK.
3. Send it for real with `max_total_credits` set to the agreed amount (`flow_generate`; `max_credits` caps each scene, and
   is the cap for `flow_extend`) and an `idempotency_key`, so a repeated call cannot buy it twice.

`FLOW_MCP_NO_SPEND=1` makes every paid call answer `NO_SPEND`. Dry runs, image batches with `flow_agent_images` and all
local tools still work. Only the user may lift it: do not look for a way around it.

## Waiting

Paid calls return job ids at once. Call `flow_wait` with them until `finished` is true; each call answers within about
40 s. `still_working` with a `task_id` is not a failure: pass that id to `flow_wait` and do not repeat the call.

## When something fails

Read `charged` and `next_action` on the job or the error, not the wording:

| Answer | Do |
|---|---|
| `charged: "maybe"`, `OUTCOME_UNKNOWN`, `TIMEOUT`, `interrupted` | **Unknown means `flow_reconcile` with the job id, never a blind retry.** It is free. With no job id, look with `flow_status` and `flow_assets` |
| `next_action: "retry"` | Safe to call again, or `flow_retry` for a job |
| `next_action: "fix_input"` | Change the request |
| `next_action: "reauth"` | The user signs in with `npm run login` |
| `next_action: "check_status"` | Look with `flow_status` before calling again |
| `BUSY` | Wait for `running_tool`, then call again |

`flow_retry` with `force: true` can pay a second time. Use it only when the result is not in Flow and the user agrees.
