import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = path.join(root, ".tmp");
await mkdir(tmpRoot, { recursive: true });
const temp = await mkdtemp(path.join(tmpRoot, "workflow-"));
const oldEnv = new Map(["TMP", "TEMP", "TMPDIR"].map(key => [key, process.env[key]]));
for (const key of oldEnv.keys()) process.env[key] = temp;
const oldGlobals = new Map(["workflowFixtureDb", "workflowFixtureFail", "fetch"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
globalThis.workflowFixtureDb = new Map();
globalThis.workflowFixtureFail = false;
let networkCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error("Unexpected workflow network request"); };
const tests = [];
const test = (name, run) => tests.push({ name, run });
let api;
const clone = value => structuredClone(value);
const state = id => api.getSessionWorkflow(id);
const current = id => state(id).goal;
const fresh = (objective = "Implement and verify the entire requested change", cap = 8) => {
  const id = api.useChatStore.getState().createSession("Workflow fixture");
  api.createGoal(id, { objective, maxGoalRounds: cap }); return id;
};
const ready = { idle: true, lastOutcome: "answer" };
const human = id => ({ sessionId: id, userInput: "Implement this change and verify it", source: "human", toolCallId: "fixture-call" });
const automatic = (id, claim) => ({ sessionId: id, userInput: "Continue the persisted goal", source: "goal", goalRound: claim });
const call = (name, args, ctx) => api.executeWorkflowTool(name, args, ctx);
const update = (id, action, extras = {}, ctx = human(id)) => call("update_goal", { goal_id: current(id).id, revision: current(id).revision, action, ...extras }, ctx);
const code = expected => error => error?.code === expected;
const denied = (result, expected) => { assert.equal(result.ok, false); assert.equal(result.content.code, expected); };

test("empty session defaults are compatible and goal definition validation is atomic", async () => {
  const id = api.useChatStore.getState().createSession();
  assert.deepEqual(state(id), { version: 1, goal: null, plan: { phase: "off", revision: 0, markdown: "", title: "", updatedAt: 0 } });
  assert.equal(api.getGoalActivation(id), "disarmed");
  for (const maxGoalRounds of [0, -1, 1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => api.createGoal(id, { objective: "valid", maxGoalRounds }), code("WORKFLOW_INVALID_ARGUMENT"));
    assert.equal(current(id), null);
  }
  assert.throws(() => api.createGoal(id, { objective: "   " }), code("WORKFLOW_INVALID_ARGUMENT"));
  const goal = api.createGoal(id, { objective: "  verify UTF-8 and preserve user files  " });
  assert.equal(goal.objective, "verify UTF-8 and preserve user files"); assert.equal(goal.maxGoalRounds, 256);
  assert.equal(goal.roundsStarted, 0); assert.equal(api.getGoalActivation(id), "armed");
  assert.throws(() => api.createGoal(id, { objective: "replacement" }), code("GOAL_ALREADY_EXISTS"));
});

test("lifecycle enforces CAS, nonterminal transitions and retained round budget", () => {
  const id = fresh(); const initial = clone(current(id));
  const edited = api.editGoal(id, { objective: "Refined completion objective", maxGoalRounds: 4 }, initial);
  assert.equal(edited.revision, 2); assert.equal(edited.createdAt, initial.createdAt);
  assert(edited.updatedAt >= initial.updatedAt);
  const before = clone(state(id));
  assert.throws(() => api.pauseGoal(id, initial), code("GOAL_STALE_REVISION")); assert.deepEqual(state(id), before);
  api.pauseGoal(id, edited); assert.equal(current(id).phase, "paused"); assert.equal(api.getGoalActivation(id), "disarmed");
  api.resumeGoal(id, current(id)); assert.equal(current(id).phase, "active"); assert.equal(current(id).roundsStarted, 0);
  api.completeGoal(id, current(id)); assert.equal(current(id).phase, "complete"); assert.equal(api.getGoalActivation(id), "disarmed");
  assert.throws(() => api.resumeGoal(id), code("GOAL_INVALID_TRANSITION"));
  const next = api.createGoal(id, { objective: "A distinct new objective", maxGoalRounds: 2 });
  assert.notEqual(next.id, initial.id); assert.equal(next.revision, 1); assert.equal(next.roundsStarted, 0);
});

test("pure eligibility rejects each unsafe boundary and admission never mutates its inputs", () => {
  const id = fresh(); const goal = clone(current(id)); const before = clone(goal);
  const cases = [
    [{ idle: false, lastOutcome: "answer" }, "busy"],
    [{ ...ready, stopping: true }, "stopping"],
    [{ ...ready, competingQueued: true }, "competing-input"],
    [{ ...ready, checkpointReady: false }, "checkpoint-pending"],
    [{ ...ready, planPending: true }, "plan-review"],
    [{ ...ready, pendingRound: { goalId: goal.id, revision: 1, round: 1 } }, "round-pending"],
    ...[undefined, "error", "aborted", "needs_input"].map(lastOutcome => [{ idle: true, lastOutcome }, "unsafe-outcome"]),
  ];
  for (const [conditions, reason] of cases) { assert.equal(api.goalRoundEligibility(goal, "armed", conditions).reason, reason); assert.equal(api.claimGoalRound(goal, "armed", conditions), null); }
  assert.equal(api.claimGoalRound(goal, "disarmed", ready), null);
  const claimed = api.claimGoalRound(goal, "armed", ready); assert.equal(claimed.claim.round, 1); assert.equal(claimed.goal.roundsStarted, 1);
  assert.deepEqual(goal, before); assert(claimed.prompt.includes(String.fromCharCode(10))); assert(claimed.prompt.includes("Round: 1/8"));
  assert(claimed.prompt.includes(JSON.stringify(goal.objective)));
});

test("duplicate idle events cannot start two rounds and stale completion cannot clear a later claim", async () => {
  const id = fresh();
  const first = api.claimNextGoalRound(id, ready); assert(first);
  assert.equal(api.claimNextGoalRound(id, ready), null); assert.equal(current(id).roundsStarted, 1);
  assert.equal(api.isGoalRoundClaimCurrent(id, first.claim), true);
  assert.equal(api.finishGoalRun(id, "answer", { ...first.claim, round: 9 }), false);
  assert.equal(api.claimNextGoalRound(id, ready), null);
  assert.equal(api.finishGoalRun(id, "answer", first.claim), true);
  const second = api.claimNextGoalRound(id, { idle: true }); assert.equal(second.claim.round, 2);
  assert.equal(api.finishGoalRun(id, "answer", first.claim), false);
  assert.equal(api.claimNextGoalRound(id, ready), null); assert.equal(api.isGoalRoundClaimCurrent(id, second.claim), true);
});

test("Stop preserves durable phase, invalidates pending work and never restarts from late success", () => {
  const id = fresh(); const round = api.claimNextGoalRound(id, ready); const ref = clone(current(id));
  const notifications = []; const unsubscribe = api.subscribeGoalActivation(sessionId => notifications.push(sessionId));
  api.stopGoalContinuation(id);
  assert.equal(current(id).phase, "active"); assert.equal(current(id).revision, ref.revision);
  assert.equal(api.getGoalActivation(id), "disarmed"); assert.equal(api.isGoalRoundClaimCurrent(id, round.claim), false);
  assert.equal(api.finishGoalRun(id, "answer", round.claim), false); assert.equal(api.claimNextGoalRound(id, ready), null);
  api.resumeGoal(id, ref); assert.equal(api.getGoalActivation(id), "armed"); assert.equal(current(id).roundsStarted, 1);
  assert.equal(api.isGoalRoundClaimCurrent(id, round.claim), false);
  unsubscribe(); assert(notifications.filter(value => value === id).length >= 2);
});

test("error, aborted and needs_input outcomes disarm automatic work until explicit resume", () => {
  for (const outcome of ["error", "aborted", "needs_input"]) {
    const id = fresh(); const round = api.claimNextGoalRound(id, ready);
    assert.equal(api.finishGoalRun(id, outcome, round.claim), true); assert.equal(api.getGoalActivation(id), "disarmed");
    assert.equal(api.claimNextGoalRound(id, ready), null); assert.equal(current(id).phase, "active");
    api.resumeGoal(id); assert.equal(api.claimNextGoalRound(id, { idle: true }), null);
    api.finishGoalRun(id, "answer"); assert.equal(api.claimNextGoalRound(id, { idle: true }).claim.round, 2);
  }
});

test("round cap counts only automatic admissions and resume never resets consumed rounds", () => {
  const id = fresh("One automatic round", 1); assert.equal(current(id).roundsStarted, 0);
  api.finishGoalRun(id, "answer"); const one = api.claimNextGoalRound(id, ready); assert.equal(one.claim.round, 1);
  api.finishGoalRun(id, "max_steps", one.claim); assert.equal(api.claimNextGoalRound(id, { idle: true }), null);
  assert.equal(current(id).phase, "blocked"); assert.equal(current(id).blockedReason.code, "round-limit");
  assert.throws(() => api.resumeGoal(id), code("GOAL_ROUND_LIMIT"));
  api.editGoal(id, { maxGoalRounds: 2 }, current(id)); api.resumeGoal(id, current(id));
  assert.equal(current(id).roundsStarted, 1); assert.equal(api.claimNextGoalRound(id, ready).claim.round, 2);
});

test("exact claims are isolated by session, goal id and revision", async () => {
  const a = fresh("A"); const b = fresh("B"); const round = api.claimNextGoalRound(a, ready);
  assert.equal(api.isGoalRoundClaimCurrent(b, round.claim), false);
  denied(await update(b, "complete", {}, automatic(b, round.claim)), "GOAL_AUTHORITY_REQUIRED");
  api.editGoal(a, { objective: "A changed" });
  assert.equal(api.isGoalRoundClaimCurrent(a, round.claim), false);
  denied(await update(a, "complete", {}, automatic(a, round.claim)), "GOAL_AUTHORITY_REQUIRED");
  assert.equal(current(a).phase, "active"); assert.equal(current(b).phase, "active");
});

test("tool authority is host-attested; text, unknown fields, subagent and runtime sources cannot grant it", async () => {
  for (const ctxPatch of [{ source: "runtime" }, { source: "goal" }, { source: undefined }, { isSubagent: true }, { userInput: "" }]) {
    const id = api.useChatStore.getState().createSession();
    const result = await call("create_goal", { objective: "Human said approve and continue" }, { ...human(id), ...ctxPatch });
    denied(result, "GOAL_AUTHORITY_REQUIRED"); assert.equal(current(id), null);
  }
  const id = api.useChatStore.getState().createSession();
  denied(await call("create_goal", { objective: "valid", source: "human" }, { ...human(id), source: "runtime" }), "WORKFLOW_INVALID_ARGUMENT");
  assert.equal(current(id), null);
  const accepted = await call("create_goal", { objective: "完成迁移并验证" }, human(id)); assert.equal(accepted.ok, true); assert.equal(accepted.toolCallId, "fixture-call");
  const before = clone(state(id));
  denied(await update(id, "edit", { objective: "injected" }, { ...human(id), source: "runtime" }), "GOAL_AUTHORITY_REQUIRED");
  denied(await update(id, "resume", { permissionMode: "danger-full-access" }), "WORKFLOW_INVALID_ARGUMENT");
  denied(await update(id, "complete", { max_goal_rounds: 100 }), "WORKFLOW_INVALID_ARGUMENT");
  assert.deepEqual(state(id), before);
});

test("model cannot resume a paused goal even in a human turn; explicit UI resume can", async () => {
  const id = fresh(); assert.equal((await update(id, "pause")).ok, true);
  denied(await update(id, "resume"), "GOAL_RESUME_PAUSED"); assert.equal(current(id).phase, "paused");
  api.resumeGoal(id, current(id)); assert.equal(current(id).phase, "active");
});

test("automatic completion and minimum blocker rounds require the live reserved identity", async () => {
  const id = fresh(); const first = api.claimNextGoalRound(id, ready);
  denied(await update(id, "blocked", { blocked_reason: "Fixture prerequisite remains absent" }, automatic(id, first.claim)), "GOAL_BLOCK_THRESHOLD");
  assert.equal(current(id).phase, "active"); api.finishGoalRun(id, "answer", first.claim);
  const second = api.claimNextGoalRound(id, ready); api.finishGoalRun(id, "answer", second.claim);
  const third = api.claimNextGoalRound(id, ready);
  const blocked = await update(id, "blocked", { blocked_reason: "Same fixture prerequisite is absent after three rounds" }, automatic(id, third.claim));
  assert.equal(blocked.ok, true); assert.equal(current(id).phase, "blocked"); assert.equal(api.getGoalActivation(id), "disarmed");
  const done = fresh(); const round = api.claimNextGoalRound(done, ready);
  assert.equal((await update(done, "complete", {}, automatic(done, round.claim))).ok, true);
  assert.equal(current(done).phase, "complete"); assert.equal(api.claimNextGoalRound(done, ready), null);
});

test("plan submission retains read-only mode, preserves its round claim and cannot self-approve", async () => {
  const id = fresh(); const permissionBefore = api.useChatStore.getState().sessions.find(value => value.id === id).permissionMode;
  const entered = await call("enter_plan_mode", {}, human(id)); assert.equal(entered.ok, true); assert.equal(api.isPlanMode(state(id)), true);
  const round = api.claimNextGoalRound(id, ready);
  const bad = await call("exit_plan_mode", { plan: "No heading" }, automatic(id, round.claim)); denied(bad, "PLAN_INVALID_DOCUMENT");
  assert.equal(state(id).plan.phase, "planning");
  const document = ["# Implement agreed migration", "", "Inspect source, implement, and verify the requested behavior."].join(String.fromCharCode(10));
  const submitted = await call("exit_plan_mode", { plan: document }, automatic(id, round.claim));
  assert.equal(submitted.ok, true); assert.equal(submitted.content.approved, false); assert.equal(submitted.content.requiresUserApproval, true);
  assert.equal(state(id).plan.phase, "awaiting-approval"); assert.equal(api.isGoalRoundClaimCurrent(id, round.claim), true);
  assert.equal(api.claimNextGoalRound(id, ready), null);
  denied(await call("approve_plan", { approved: true }, human(id)), "WORKFLOW_TOOL_NOT_FOUND");
  denied(await call("exit_plan_mode", { plan: document, approved: true }, human(id)), "WORKFLOW_INVALID_ARGUMENT");
  assert.equal(api.isPlanMode(state(id)), true); assert.throws(() => api.renderApprovedPlanPrompt(state(id)), code("PLAN_NOT_APPROVED"));
  api.finishGoalRun(id, "needs_input", round.claim); assert.equal(api.getGoalActivation(id), "disarmed");
  const approved = api.approvePlan(id, state(id).plan.revision); assert.equal(approved.plan.phase, "approved");
  assert.equal(api.isPlanMode(approved), false); assert.equal(api.getGoalActivation(id), "armed");
  assert(api.renderApprovedPlanPrompt(approved).includes(document));
  assert.equal(api.useChatStore.getState().sessions.find(value => value.id === id).permissionMode, permissionBefore);
});

test("plan review CAS rejects stale documents and cross-session approval; feedback requires new submission", () => {
  const a = fresh(); const b = fresh(); api.enterPlanMode(a); api.submitPlan(a, "# Initial plan");
  const firstRevision = state(a).plan.revision; api.submitPlan(a, "# Revised plan");
  assert.throws(() => api.approvePlan(a, firstRevision), code("PLAN_STALE_REVISION"));
  assert.throws(() => api.approvePlan(b, state(a).plan.revision), code("PLAN_STALE_REVISION"));
  api.requestPlanChanges(a, "Preserve the current data format", state(a).plan.revision);
  assert.equal(state(a).plan.phase, "planning"); assert.equal(state(a).plan.feedback, "Preserve the current data format");
  assert.throws(() => api.approvePlan(a, state(a).plan.revision), code("PLAN_NOT_AWAITING_APPROVAL"));
  assert(api.renderWorkflowPrompt(state(a), "armed").includes("Preserve the current data format"));
  api.submitPlan(a, "# Reviewed plan"); api.approvePlan(a, state(a).plan.revision);
  const approvedRevision = state(a).plan.revision;
  assert.throws(() => api.approvePlan(a, approvedRevision), code("PLAN_NOT_AWAITING_APPROVAL"));
  api.enterPlanMode(a); assert.equal(state(a).plan.phase, "planning"); api.submitPlan(a, "# New review");
  api.leavePlanMode(a); assert.equal(state(a).plan.phase, "off"); assert.throws(() => api.renderApprovedPlanPrompt(state(a)), code("PLAN_NOT_APPROVED"));
  assert.equal(state(b).plan.phase, "off");
});

test("aborted tool invocation and malformed arguments do not mutate metadata", async () => {
  const id = fresh(); const controller = new AbortController(); controller.abort(); const before = clone(state(id));
  denied(await update(id, "complete", {}, { ...human(id), signal: controller.signal }), "WORKFLOW_ABORTED");
  denied(await call("get_goal", [], human(id)), "WORKFLOW_INVALID_ARGUMENT");
  denied(await call("enter_plan_mode", {}, { ...human(id), source: "runtime" }), "GOAL_AUTHORITY_REQUIRED");
  assert.deepEqual(state(id), before);
});

test("real split-session flush retains durable workflow and a fresh module reload starts disarmed", async () => {
  const id = fresh("Persist this objective", 4); const round = api.claimNextGoalRound(id, ready); api.finishGoalRun(id, "answer", round.claim);
  api.enterPlanMode(id); api.submitPlan(id, "# Durable plan");
  const expected = clone(state(id)); await api.flushChatStorage();
  const saved = JSON.parse(globalThis.workflowFixtureDb.get("eaicoding-chat-session:" + id));
  assert.deepEqual(saved.workflow, expected); assert.equal(saved.workflow.goal.roundsStarted, 1);
  assert.equal(Object.hasOwn(saved.workflow.goal, "activation"), false); assert.equal(Object.hasOwn(saved.workflow.goal, "pendingRound"), false);
  const reload = await import(pathToFileURL(path.join(temp, "runtime.mjs")).href + "?reload=independent");
  await reload.useChatStore.persist.rehydrate();
  assert.deepEqual(reload.getSessionWorkflow(id), expected); assert.equal(reload.getGoalActivation(id), "disarmed");
  assert.equal(reload.claimNextGoalRound(id, ready), null);
  reload.resumeGoal(id, reload.getSessionWorkflow(id).goal); assert.equal(reload.getGoalActivation(id), "armed");
  assert.equal(reload.claimNextGoalRound(id, ready), null, "pending plan still needs explicit approval");
  reload.approvePlan(id, reload.getSessionWorkflow(id).plan.revision); const continued = reload.claimNextGoalRound(id, ready);
  assert.equal(continued.claim.round, 2); await reload.flushChatStorage();
});

test("same-process hydration and imported copies cannot restore automatic authority", async () => {
  const id = fresh(); await api.flushChatStorage(); assert.equal(api.getGoalActivation(id), "armed");
  await api.useChatStore.persist.rehydrate(); assert.equal(api.getGoalActivation(id), "disarmed");
  const imported = clone(state(id)); imported.goal.activation = "armed";
  api.useChatStore.getState().updateSession(id, { workflow: imported });
  assert.equal(api.getGoalActivation(id), "disarmed"); assert.equal(api.claimNextGoalRound(id, ready), null);
  api.resumeGoal(id, current(id)); assert.equal(api.getGoalActivation(id), "armed");
});

test("corrupt durable metadata fails closed and missing sessions cannot acquire a goal", () => {
  const id = fresh(); const corrupt = clone(state(id)); corrupt.goal.roundsStarted = -1;
  api.useChatStore.getState().updateSession(id, { workflow: corrupt });
  assert.throws(() => api.getSessionWorkflow(id), code("WORKFLOW_INVALID_STATE"));
  assert.throws(() => api.claimNextGoalRound(id, ready), code("WORKFLOW_INVALID_STATE"));
  assert.throws(() => api.createGoal("missing-session", { objective: "No owner" }), code("WORKFLOW_SESSION_NOT_FOUND"));
});

test("a failed durability checkpoint is observable and Stop prevents dispatch retry", async () => {
  const id = fresh(); await api.flushChatStorage();
  try {
    globalThis.workflowFixtureFail = true; const round = api.claimNextGoalRound(id, ready);
    await assert.rejects(api.flushChatStorage(), /Injected workflow persistence failure/);
    api.stopGoalContinuation(id); assert.equal(api.isGoalRoundClaimCurrent(id, round.claim), false); assert.equal(api.claimNextGoalRound(id, ready), null);
    // Leave a full event-loop turn for any derived rejection; strict mode must remain alive.
    await new Promise(resolve => setImmediate(resolve));
  } finally { globalThis.workflowFixtureFail = false; }
});

let failed = 0;
try {
  await build({
    stdin: { contents: [
      "export * from './services/workflow/state';",
      "export * from './services/workflow/driver';",
      "export * from './services/workflow/session';",
      "export * from './services/workflow/tools';",
      "export { useChatStore } from './stores/chat';",
      "export { flushChatStorage } from './stores/chat-storage';",
    ].join(String.fromCharCode(10)), resolveDir: path.join(root, "src"), loader: "ts" },
    outfile: path.join(temp, "runtime.mjs"), bundle: true, platform: "node", format: "esm", target: "node22",
    tsconfig: path.join(root, "tsconfig.json"), logLevel: "silent",
    plugins: [{ name: "workflow-transports-only", setup(builder) {
      const stubs = new Map([
        ["@/lib/idb-storage", "idb"], ["@/stores/settings", "settings"], ["@/services/agent/tool-output-store", "outputs"],
      ]);
      builder.onResolve({ filter: new RegExp("^@/") }, args => stubs.has(args.path) ? { path: stubs.get(args.path), namespace: "workflow-fixture" } : undefined);
      builder.onLoad({ filter: /.*/, namespace: "workflow-fixture" }, args => ({ loader: "ts", contents: args.path === "idb"
        ? [
          "export const idbStorage = {",
          "async getItem(key) { return globalThis.workflowFixtureDb.get(key) ?? null; },",
          "async setItem(key, value) { if (globalThis.workflowFixtureFail) throw new Error('Injected workflow persistence failure'); globalThis.workflowFixtureDb.set(key, value); },",
          "async removeItem(key) { globalThis.workflowFixtureDb.delete(key); }",
          "};",
        ].join(String.fromCharCode(10))
        : args.path === "settings" ? "export const useSettingsStore = { getState: () => ({ defaultPermissionMode: 'read-only' }) };"
        : "export async function clearToolOutputs() {}",
      }));
    } }],
  });
  api = await import(pathToFileURL(path.join(temp, "runtime.mjs")).href); await api.useChatStore.persist.rehydrate();
  for (const item of tests) {
    try { await item.run(); await api.flushChatStorage().catch(() => {}); console.log("PASS " + item.name); }
    catch (error) { failed++; console.error("FAIL " + item.name); console.error(error.stack ?? error); globalThis.workflowFixtureFail = false; }
  }
  assert.equal(networkCalls, 0);
  console.log(`Workflow checks: ${tests.length - failed}/${tests.length}; network=${networkCalls}; real provider/native calls=0`);
} finally {
  if (api) await api.flushChatStorage().catch(() => {});
  for (const [key, descriptor] of oldGlobals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
  for (const [key, value] of oldEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await rm(temp, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
