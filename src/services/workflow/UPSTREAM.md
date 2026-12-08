# Workflow upstream mapping

This directory adapts DeepSeek Harness commit `da0d9842537f4ce472691d53ad9467eaa5a0b0a8` (2026 DeepSeek, MIT). The source checkout was read at `D:/Programs/deepseek-harness`; no upstream files were changed.

| Local area | Upstream source | Retained mechanism / host adaptation |
| --- | --- | --- |
| `types.ts`, `state.ts` goal types | `packages/goal/goal/src/types.ts` | GoalRef/revision, phase, blocked reason, cap, admitted rounds, timestamps; activation is excluded from durable state. |
| `state.ts` lifecycle | `packages/goal/goal/src/index.ts` (`resolveObjective`, `resolveMaxGoalRounds`, `create`, `edit`, `pause`, `resume`, `complete`, `block`, `expectCurrent`, `nextMutationTime`) | Normalize objective; positive safe-integer cap (default 256); exact revision checks; resume budget check; non-decreasing mutation time; phase transitions. |
| `driver.ts`, `session.ts` round admission | `packages/goal/goal-round-driver/src/index.ts` (`drivable`, `readyToDrive`, `readyAfterCheckpoint`, `validReservation`, `drive`, `disarm`); `packages/goal/goal/src/fold.ts` (`applyGoalEvent`) | Check live authority, quiescence, competing prompts, checkpoint, exact round identity, one pending round and cap. A synchronous Zustand commit replaces the upstream log append; the host flushes IndexedDB before dispatch and rechecks the claim. Only automatic admitted goal rounds count; initial human work does not. |
| `driver.ts` continuation text | `packages/goal/goal-round-driver/src/prompt.ts` (`renderGoalRoundPrompt`) | Continuation wording is copied, with the host string replacing upstream ContentBlock[]. |
| `tools.ts` goal tools | `packages/goal/tool-goal/src/index.ts`, `packages/goal/tool-goal/src/authority.ts` | create/get/update names, direct root human authority for create/edit/pause/resume, exact round authority for complete/blocked, model cannot resume paused goals, minimum three rounds for a model-reported blocker. Host-attested ctx replaces the upstream live-Agent/turn projection. |
| `state.ts`, `session.ts`, `tools.ts` planning | `packages/plan/plan-mode/src/index.ts` (exit tool at lines 312-404, mode selection/boundary at lines 480-518) | Whole Markdown plan must begin with a # heading. Model submission retains planning and waits for explicit human review. UI approval is revision-checked; no model approval or permission-elevation tool exists. The host ends the submit turn and starts a new human-approved run instead of suspending a tool interaction. Mode changes are read again at each host tool boundary. |

## Integration contract

- `SessionWorkflow` lives in `ChatSession.workflow`; all writes use `useChatStore.getState().updateSession(id, { workflow })`. Existing `update_plan` and Timeline remain independent.
- `getGoalActivation` reads a process-local map tied to the exact in-memory goal snapshot. New module instances, hydration and imported copies start disarmed even if the durable goal remains active. Activation and pending claims are never serialized.
- `claimNextGoalRound` synchronously reserves one round. The host must serialize idle scheduling, await `flushChatStorage`, recheck `isGoalRoundClaimCurrent` after awaits, dispatch the returned prompt with source `goal` and `goalRound: claim`, then call `finishGoalRun`. Flush/queue errors and Stop call `stopGoalContinuation`.
- `error`, `aborted`, `needs_input`, awaiting plan approval, competing prompts and incomplete checkpoints are ineligible for blind continuation. Normal complete/paused/blocked goals cannot continue. Consumed rounds are never reset by resume.
- Model-tool ctx is supplied by the runner, not decoded from model arguments or message text. Missing source is not human authorization. `source: human` means a trusted top-level human turn, not just a user-role message.
- Planning adds an environment read-only restriction without modifying session permissions. Workflow metadata tools remain usable. UI-only `approvePlan` authorizes this reviewed plan; no environment permission is raised.
- Runtime metadata is session-scoped. Store deletion never grants authority to a new goal because ids and snapshot identity differ.

## Validation

`scripts/test-workflow.mjs` imports the production workflow modules, Zustand store, split-session persistence and flush function. It stubs only IndexedDB transport, settings lookup and unrelated tool-output cleanup. Tests cover lifecycle/CAS, input validation, cap accounting, duplicate/stale claims, stopped/error runs, source authority and cross-session identity, plan approval/revision, persistence and independent-module reload/disarm. No model provider, network, native command or external environment mutation is used.

## License

MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
