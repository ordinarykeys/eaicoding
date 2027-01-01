import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

// Uses the same real App, IndexedDB, runner and production CSS as test-ui-smoke.
export async function runWorkflowUiTests({ context, origin, screenshots, errors }) {
  const page = await context.newPage();
  const evidence = [];
  const ownedSessions = [];
  const viewport = { width: 1366, height: 900 };
  const entry = () => page.getByRole('button', { name: '添加与快捷操作', exact: true });
  const input = () => page.getByRole('textbox', { name: '消息输入框', exact: true });
  const state = () => page.evaluate(() => { const chat = window.fixtureChat.getState(); return structuredClone(chat.sessions.find(item => item.id === chat.activeSessionId)); });
  const requestCount = () => page.evaluate(() => window.fixtureRequests.length);
  const idle = () => page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return !chat.sessions.find(item => item.id === chat.activeSessionId)?.messages.some(message => message.isStreaming); });
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const screen = async name => page.screenshot({ path: path.join(screenshots, 'workflow-' + name + '.png'), animations: 'disabled' });
  const check = async (name, run) => {
    const started = Date.now();
    await run();
    evidence.push({ name, status: 'pass', elapsedMs: Date.now() - started, session: await state(), requests: await requestCount() });
    console.log('PASS workflow UI: ' + name);
  };
  const createSession = async title => {
    const id = await page.evaluate(title => { const chat = window.fixtureChat.getState(); const id = chat.createSession(title); chat.setWorkspace(id, 'D:/fixture/workflow-workspace'); return id; }, title);
    ownedSessions.push(id); await settle(); return id;
  };
  const active = async sessionId => { await page.evaluate(sessionId => window.fixtureChat.getState().setActiveSession(sessionId), sessionId); await settle(); };
  const workflow = () => page.evaluate(() => { const chat = window.fixtureChat.getState(); return structuredClone(window.fixtureWorkflow.getSessionWorkflow(chat.activeSessionId)); });
  const timeline = () => page.evaluate(() => { const chat = window.fixtureChat.getState(); return structuredClone(window.fixtureTimeline.getTimeline(chat.activeSessionId)); });
  const selectPermission = async label => {
    await page.getByRole('button', { name: '会话权限', exact: true }).click();
    await page.getByRole('menuitemradio').filter({ has: page.getByText(label, { exact: true }) }).click();
  };
  const menu = async label => { await entry().click(); await page.getByRole('menuitem', { name: label, exact: true }).click(); };
  const sameRequests = async (before, note) => assert.equal(await requestCount(), before, note);
  const bounds = async (target, label) => {
    const geometry = await target.evaluate(node => {
      const rect = node.getBoundingClientRect(); const style = getComputedStyle(node);
      const center = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, topmost: !!center && node.contains(center), background: style.backgroundColor, radius: style.borderTopLeftRadius, viewport: [innerWidth, innerHeight] };
    });
    assert(geometry.width > 0 && geometry.height > 0, label + ' is painted');
    assert(geometry.x >= 0 && geometry.y >= 0 && geometry.x + geometry.width <= geometry.viewport[0] + 1 && geometry.y + geometry.height <= geometry.viewport[1] + 1, label + ' fits the viewport: ' + JSON.stringify(geometry));
    assert(geometry.scrollWidth <= geometry.clientWidth + 1, label + ' has no horizontal clipping');
    assert(geometry.topmost, label + ' paints above its background');
    return geometry;
  };
  const replies = async items => page.evaluate(items => { window.fixtureWorkflowResponses = items; }, items);
  const send = async text => { await input().fill(text); await input().press('Enter'); };
  const boot = async () => {
    await page.goto(origin);
    await page.waitForFunction(() => window.fixtureChat && window.fixtureWorkflow && window.fixtureTimeline && window.fixtureHistory);
    assert.deepEqual(await page.evaluate(() => window.fixtureHistory.invoke('session_history_pending_restores')), { restores: [], complete: true }, 'Workflow fixture starts with a complete history-recovery scan');
    await page.evaluate(() => {
      sessionStorage.setItem('workflow-ui-preserve-settings', '1');
      window.fixtureAccountView = { signedIn: true, name: '工作流测试账号', contact: 'workflow@fixture.invalid', phase: 'signed-in', error: null, attemptId: null };
      window.fixtureAccountStore.setState({ view: window.fixtureAccountView });
      window.fixtureStreamMode = false;
      window.fixtureWorkflowResponses = [];
      window.fixtureWorkflowReply = request => {
        const reply = window.fixtureWorkflowResponses.shift();
        if (!reply) throw new Error('Unexpected workflow model request: ' + JSON.stringify(request.body));
        if (reply.error) throw new Error(reply.error);
        if (reply.status) return { status: reply.status, statusText: 'Fixture model failure', text: JSON.stringify({ error: { message: reply.text } }) };
        if (reply.defer) return new Promise(resolve => { window.fixtureWorkflowRelease = () => { window.fixtureWorkflowResponses.unshift({ ...reply, defer: false }); resolve(window.fixtureWorkflowReply(request)); }; });
        const sse = value => 'data: ' + JSON.stringify(value) + String.fromCharCode(10, 10);
        let text = sse({ type: 'message_start', message: { id: 'workflow-' + crypto.randomUUID(), type: 'message', role: 'assistant', content: [], model: request.body.model, usage: { input_tokens: 20, output_tokens: 0 } } });
        if (reply.calls) {
          reply.calls.forEach((call, index) => {
            text += sse({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: call.id ?? ('wf-call-' + crypto.randomUUID()), name: call.name, input: {} } });
            const argumentsValue = { ...call.arguments };
            if (argumentsValue.id === '$latest-timeline-discussion') { const chat = window.fixtureChat.getState(); argumentsValue.id = window.fixtureTimeline.getTimeline(chat.activeSessionId).view.annotations.at(-1).id; }
            if (argumentsValue.goal_id === '$current-goal') { const chat = window.fixtureChat.getState(); const goal = window.fixtureWorkflow.getSessionWorkflow(chat.activeSessionId).goal; argumentsValue.goal_id = goal.id; argumentsValue.revision = goal.revision; }
            text += sse({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(argumentsValue) } });
            text += sse({ type: 'content_block_stop', index });
          });
        } else {
          text += sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          text += sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.text ?? '工作流验收回复' } });
          text += sse({ type: 'content_block_stop', index: 0 });
        }
        text += sse({ type: 'message_delta', delta: { stop_reason: reply.calls ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 10 } });
        text += sse({ type: 'message_stop' });
        return { status: 200, statusText: 'OK', text };
      };
    });
    // A restored plan awaiting approval intentionally hides the composer from accessibility queries.
    await page.locator('[aria-label="消息输入框"]').waitFor({ state: 'attached' });
  };
  let originalSession;
  page.on('pageerror', error => errors.push('workflow: ' + error.message));
  try {
    await page.setViewportSize(viewport);
    await boot();
    originalSession = await page.evaluate(() => window.fixtureChat.getState().activeSessionId);
    await check('goal and plan menus preserve the draft and require an explicit action', async () => {
      await createSession('工作流菜单验收');
      await input().fill('WORKFLOW_DRAFT_MUST_NOT_SEND');
      const before = await requestCount();
      await menu('目标');
      const goal = page.getByRole('dialog', { name: '目标', exact: true });
      await goal.waitFor();
      await goal.getByRole('textbox', { name: '目标内容', exact: true }).fill('WORKFLOW_UNSAVED_OBJECTIVE');
      await goal.getByRole('spinbutton', { name: '自动继续轮次上限', exact: true }).fill('2');
      await page.keyboard.press('Escape');
      await goal.waitFor({ state: 'hidden' });
      assert.equal(await input().inputValue(), 'WORKFLOW_DRAFT_MUST_NOT_SEND');
      assert.equal((await state()).workflow?.goal ?? null, null, 'cancelling does not create a goal');
      await sameRequests(before, 'opening or cancelling a goal never sends the chat draft');
      await menu('计划');
      const plan = page.getByRole('dialog', { name: '规划模式', exact: true });
      await plan.waitFor();
      await plan.getByRole('button', { name: '启用规划模式', exact: true }).click();
      await page.waitForFunction(() => { const state = window.fixtureChat.getState(); return state.sessions.find(item => item.id === state.activeSessionId)?.workflow?.plan.phase === 'planning'; });
      await sameRequests(before, 'enabling read-only planning alone never starts a model run');
      assert.equal(await input().inputValue(), 'WORKFLOW_DRAFT_MUST_NOT_SEND');
      await menu('计划');
      await plan.getByRole('button', { name: '退出规划模式', exact: true }).click();
      await page.waitForFunction(() => { const state = window.fixtureChat.getState(); return state.sessions.find(item => item.id === state.activeSessionId)?.workflow?.plan.phase === 'off'; });
      await sameRequests(before, 'leaving planning never starts a model run');
      await input().fill('');
      await screen('menus-no-send');
    });
    await check('session permission choices persist independently without sending tasks', async () => {
      const first = (await state()).id;
      const before = await requestCount();
      await selectPermission('仅可查看');
      assert.equal((await state()).permissionMode, 'read-only');
      const second = await createSession('工作流权限隔离验收');
      await selectPermission('工作区权限');
      assert.equal((await state()).permissionMode, 'workspace-write');
      await active(first);
      assert.equal((await state()).permissionMode, 'read-only');
      assert.match(await page.getByRole('button', { name: '会话权限', exact: true }).textContent(), /仅可查看/);
      await active(second);
      assert.match(await page.getByRole('button', { name: '会话权限', exact: true }).textContent(), /工作区/);
      await sameRequests(before, 'changing permissions never starts a task or sends a queued draft');
      await screen('permission-session-isolation');
    });
    await check('goal creation caps automatic rounds and lifecycle controls never duplicate work', async () => {
      await createSession('目标生命周期验收');
      const before = await requestCount();
      await replies([{ text: 'WORKFLOW_GOAL_INITIAL' }, { text: 'WORKFLOW_GOAL_AUTOMATIC' }]);
      await menu('目标');
      const dialog = page.getByRole('dialog', { name: '目标', exact: true });
      await dialog.getByRole('textbox', { name: '目标内容', exact: true }).fill('长期目标：记录目标状态，逐轮只简短回复当前验收标记，不调用环境工具。');
      await dialog.getByRole('spinbutton', { name: '自动继续轮次上限', exact: true }).fill('1');
      await dialog.getByRole('button', { name: '创建并开始', exact: true }).click();
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return chat.sessions.find(item => item.id === chat.activeSessionId)?.workflow?.goal?.phase === 'blocked'; });
      await idle();
      assert.equal(await requestCount(), before + 2, 'cap 1 permits one human request plus exactly one automatic goal request');
      assert.equal((await workflow()).goal.roundsStarted, 1);
      assert.equal((await workflow()).goal.maxGoalRounds, 1);
      assert.equal(await page.getByRole('button', { name: '继续目标', exact: true }).isEnabled(), false, 'exhausted goals require an explicit cap edit');
      await page.getByRole('button', { name: '编辑目标', exact: true }).click();
      await dialog.getByRole('textbox', { name: '目标内容', exact: true }).fill('长期目标：修订后的准确验收目标');
      await dialog.getByRole('spinbutton', { name: '自动继续轮次上限', exact: true }).fill('3');
      await dialog.getByRole('button', { name: '保存目标', exact: true }).click();
      assert.equal((await workflow()).goal.objective, '长期目标：修订后的准确验收目标');
      await sameRequests(before + 2, 'saving an edited goal does not start a task');
      await replies([{ defer: true, text: 'WORKFLOW_GOAL_RESUMED' }]);
      await page.getByRole('button', { name: '继续目标', exact: true }).click();
      await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
      await page.getByRole('button', { name: '暂停目标', exact: true }).click();
      assert.equal((await workflow()).goal.phase, 'paused');
      await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
      await idle(); await page.waitForTimeout(350);
      await sameRequests(before + 3, 'pausing during the admitted request blocks later automatic rounds');
      assert.equal((await workflow()).goal.roundsStarted, 1, 'human resume and pause retain the automatic round count');
      await screen('goal-paused');
      await page.getByRole('button', { name: '完成目标', exact: true }).click();
      assert.equal((await workflow()).goal.phase, 'complete');
      assert.equal(await page.locator('[data-goal-bar]').count(), 0);
      await sameRequests(before + 3, 'completing the goal never sends another task');
    });
    await check('goal cap 2 admits two consecutive automatic rounds and then stops exactly', async () => {
      await createSession('目标连续两轮验收');
      const before = await requestCount();
      await replies([{ text: 'WORKFLOW_CAP2_INITIAL' }, { text: 'WORKFLOW_CAP2_AUTO1' }, { text: 'WORKFLOW_CAP2_AUTO2' }]);
      await menu('目标');
      const dialog = page.getByRole('dialog', { name: '目标', exact: true });
      await dialog.getByRole('textbox', { name: '目标内容', exact: true }).fill('长期目标：每一轮只记录简短验收标记，不调用工具，不声明提前完成。');
      await dialog.getByRole('spinbutton', { name: '自动继续轮次上限', exact: true }).fill('2');
      await dialog.getByRole('button', { name: '创建并开始', exact: true }).click();
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); const goal = chat.sessions.find(item => item.id === chat.activeSessionId)?.workflow?.goal; return goal?.phase === 'blocked' && goal.roundsStarted === 2; });
      await idle(); await page.waitForTimeout(250);
      await sameRequests(before + 3, 'one initial human round and two consecutive automatic rounds produce exactly three requests');
      assert.equal((await workflow()).goal.maxGoalRounds, 2);
      assert.equal((await workflow()).goal.roundsStarted, 2);
      assert.equal(await page.getByRole('button', { name: '继续目标', exact: true }).isEnabled(), false);
      assert.equal(await page.evaluate(() => window.fixtureWorkflowResponses.length), 0, 'every admitted round consumes its own response');
      await screen('goal-cap2');
      await page.getByRole('button', { name: '完成目标', exact: true }).click();
    });
    await check('planning stays read-only until the exact submitted plan is approved', async () => {
      await createSession('规划审批验收');
      await selectPermission('工作区权限');
      await menu('计划');
      const review = page.getByRole('dialog', { name: '规划模式', exact: true });
      await review.getByRole('button', { name: '启用规划模式', exact: true }).click();
      const originalPlan = '# WORKFLOW_PLAN_V1\n\n1. 先读取需求与源码。\n2. 用户批准后再修改文件。';
      const before = await requestCount();
      const writes = await page.evaluate(() => window.fixtureWrites?.length ?? 0);
      const reads = await page.evaluate(() => window.fixtureReads?.length ?? 0);
      await replies([{ calls: [{ name: 'exit_plan_mode', arguments: { plan: originalPlan } }, { name: 'read_file', arguments: { path: 'D:/fixture/workflow-workspace/PLAN_MUST_NOT_READ.txt' } }] }]);
      await send('请先规划本次工作，提交完整计划并等待批准，不修改文件。');
      await review.waitFor(); await idle();
      assert.equal((await workflow()).plan.phase, 'awaiting-approval');
      assert.equal((await workflow()).plan.markdown, originalPlan);
      assert.equal((await state()).permissionMode, 'workspace-write', 'planning cannot raise the session permission mode');
      assert.equal(await page.evaluate(() => window.fixtureWrites?.length ?? 0), writes, 'plan submission cannot write to the environment');
      assert.equal(await page.evaluate(() => window.fixtureReads?.length ?? 0), reads, 'the rest of a submitted-plan batch cannot read the environment before approval');
      const planTrace = (await state()).messages.at(-1).agentTrace;
      assert(planTrace.steps.flatMap(step => step.toolResults).some(result => result.toolName === 'read_file' && !result.ok), 'unexecuted read keeps a paired failure result');
      const pendingRequests = await requestCount();
      assert(pendingRequests > before && pendingRequests <= before + 2, 'plan submission remains a bounded model turn');
      await page.waitForTimeout(250);
      await sameRequests(pendingRequests, 'awaiting approval cannot automatically start execution');
      assert.match(await review.getByRole('article', { name: '已提交计划', exact: true }).textContent(), /WORKFLOW_PLAN_V1/);
      await screen('plan-awaiting-approval');
      await review.getByRole('button', { name: '要求修改计划', exact: true }).click();
      await review.getByRole('textbox', { name: '修改意见', exact: true }).fill('WORKFLOW_FEEDBACK：补充回滚和验证步骤');
      const revisedPlan = '# WORKFLOW_PLAN_V2\n\n1. 回读原文件。\n2. 修改后验证。\n3. 失败时回滚。';
      await replies([{ defer: true, calls: [{ name: 'exit_plan_mode', arguments: { plan: revisedPlan } }] }]);
      await review.getByRole('button', { name: '提交修改意见', exact: true }).click();
      await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
      assert.equal((await workflow()).plan.phase, 'planning');
      assert.equal((await workflow()).plan.feedback, 'WORKFLOW_FEEDBACK：补充回滚和验证步骤');
      await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
      await review.waitFor(); await idle();
      assert.equal((await workflow()).plan.phase, 'awaiting-approval');
      assert.equal((await workflow()).plan.markdown, revisedPlan);
      assert.equal(await page.evaluate(() => window.fixtureWrites?.length ?? 0), writes);
      const approvedRevision = (await workflow()).plan.revision;
      const approvalsBefore = await requestCount();
      await replies([{ text: 'WORKFLOW_PLAN_APPROVED_EXECUTION' }]);
      await review.getByRole('button', { name: '批准计划并执行', exact: true }).click();
      await page.getByText('WORKFLOW_PLAN_APPROVED_EXECUTION', { exact: true }).waitFor(); await idle();
      assert.equal((await workflow()).plan.phase, 'approved');
      assert((await workflow()).plan.revision > approvedRevision);
      await sameRequests(approvalsBefore + 1, 'one explicit approval starts exactly one execution request');
      assert.equal((await state()).permissionMode, 'workspace-write');
      assert.match(await page.evaluate(() => JSON.stringify(window.fixtureRequests.at(-1))), /WORKFLOW_PLAN_V2/);
      await screen('plan-approved');
    });
    await check('full permission needs risk acknowledgement and default changes affect new sessions only', async () => {
      const current = (await state()).id;
      const before = await requestCount();
      await selectPermission('完全权限');
      const risk = page.getByRole('dialog', { name: '确认启用完全权限？', exact: true });
      await risk.waitFor();
      assert.equal(await risk.getByRole('button', { name: '启用完全权限', exact: true }).isEnabled(), false);
      await risk.getByRole('button', { name: '取消', exact: true }).click();
      assert.equal((await state()).permissionMode, 'workspace-write');
      await selectPermission('完全权限');
      await risk.getByRole('checkbox', { name: '我已了解风险并同意启用完全权限', exact: true }).check();
      await risk.getByRole('button', { name: '启用完全权限', exact: true }).click();
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return chat.sessions.find(item => item.id === chat.activeSessionId)?.permissionMode === 'danger-full-access'; });
      await selectPermission('工作区权限');
      await page.getByRole('button', { name: '账号菜单', exact: true }).click();
      await page.getByRole('menuitem', { name: '设置', exact: true }).click();
      const settings = page.getByRole('dialog', { name: '设置', exact: true });
      await page.getByRole('tab', { name: '通用', exact: true }).click();
      const defaultTrigger = settings.getByRole('button', { name: '默认权限', exact: true });
      await defaultTrigger.click();
      const defaultMenu = settings.getByRole('menu', { name: '默认权限', exact: true });
      await defaultMenu.waitFor();
      assert.equal(await defaultMenu.evaluate(node => node.contains(document.activeElement)), true, 'the default permission menu receives focus inside the settings modal');
      const menuBox = await bounds(defaultMenu, 'default permission menu inside settings');
      const settingsBox = await settings.boundingBox();
      assert(menuBox.x >= settingsBox.x && menuBox.y >= settingsBox.y && menuBox.x + menuBox.width <= settingsBox.x + settingsBox.width + 1 && menuBox.y + menuBox.height <= settingsBox.y + settingsBox.height + 1, 'default permission menu is clamped inside the settings dialog');
      await page.keyboard.press('Escape');
      await defaultMenu.waitFor({ state: 'hidden' });
      assert.equal(await settings.isVisible(), true, 'Escape closes only the permission menu');
      assert.equal(await defaultTrigger.evaluate(node => node === document.activeElement), true, 'Escape restores focus to the default permission trigger');
      await defaultTrigger.click();
      await defaultMenu.getByRole('menuitemradio').filter({ has: page.getByText('仅可查看', { exact: true }) }).click();
      evidence.push({ name: 'default-permission-menu', geometry: menuBox, settings: settingsBox });
      assert.equal(await page.evaluate(() => window.fixtureSettings.getState().defaultPermissionMode), 'read-only');
      await page.getByRole('button', { name: '关闭设置', exact: true }).click();
      assert.equal((await state()).permissionMode, 'workspace-write', 'editing the default cannot change this existing session');
      await createSession('默认权限新会话验收');
      assert.equal((await state()).permissionMode, 'read-only');
      await active(current);
      await sameRequests(before, 'risk confirmation and default preferences do not start model requests');
      await screen('permission-defaults');
    });
    await check('manual compaction summarizes real history without adding a human task or deleting evidence', async () => {
      await createSession('手动上下文压缩验收');
      await page.evaluate(() => {
        const chat = window.fixtureChat.getState(), id = chat.activeSessionId;
        for (let index = 0; index < 24; index++) {
          chat.appendMessage(id, { role: 'user', content: 'MANUAL_USER_' + index + ' ' + '保留任务目标与约束，历史资料。'.repeat(80) });
          chat.appendMessage(id, { role: 'assistant', content: 'MANUAL_ASSISTANT_' + index + ' ' + '已核对的决策与进展。'.repeat(80) });
        }
        chat.appendMessage(id, { role: 'assistant', content: 'MANUAL_VISIBLE_LAST', agentTrace: { goal: '手动压缩验收', steps: [], outcome: 'answer', finalAnswer: 'MANUAL_VISIBLE_LAST', startedAt: 1, endedAt: 2, toolCallCount: 0 } });
      });
      await input().fill('MANUAL_DRAFT_MUST_REMAIN');
      const before = await state();
      const requests = await requestCount();
      await replies([{ defer: true, text: '目标与约束：保留全部任务约束。决策与进展：WORKFLOW_MANUAL_SUMMARY。验证与风险：仅为历史摘要，没有执行新任务。下一步：等待用户。' }]);
      await menu('压缩上下文');
      await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
      if (await entry().isEnabled()) {
        await entry().click();
        assert.equal(await page.getByRole('menuitem', { name: '压缩上下文', exact: true }).isEnabled(), false, 'busy compaction cannot be started again');
        await page.keyboard.press('Escape');
      }
      await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
      await page.getByText('上下文已压缩', { exact: true }).waitFor();
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return chat.sessions.find(item => item.id === chat.activeSessionId)?.messages.at(-1)?.agentTrace?.contextBudget?.compactions > 0; });
      const after = await state();
      assert.deepEqual(after.messages.map(({ id, role, content }) => ({ id, role, content })), before.messages.map(({ id, role, content }) => ({ id, role, content })), 'visible messages and evidence are preserved exactly');
      assert.equal(after.messages.filter(item => item.role === 'user').length, before.messages.filter(item => item.role === 'user').length);
      assert.equal(await input().inputValue(), 'MANUAL_DRAFT_MUST_REMAIN');
      const trace = after.messages.at(-1).agentTrace;
      assert(trace.replacementHistory.length < before.messages.length, 'model projection replaces the old prefix');
      assert.match(JSON.stringify(trace.replacementHistory), /WORKFLOW_MANUAL_SUMMARY/);
      assert(trace.contextBudget.breakdown && trace.contextBudget.inputTokens > 0, 'the resulting budget and real composition are recalculated');
      await sameRequests(requests + 1, 'manual compaction sends exactly the summary request');
      await screen('manual-compaction');
      await input().fill('');
    });
    await check('permission approval waits, grants one call, rejects and cancels without a write', async () => {
      const sessionId = await createSession('逐次工具审批验收');
      await selectPermission('工作区权限');
      await page.evaluate(() => {
        const scopes = new Map(), permits = new Map();
        window.fixturePermissionEvents = [];
        window.fixtureWorkflowRuntime = input => {
          const operation = input.operation;
          if (!operation.startsWith('scope.')) return undefined;
          window.fixturePermissionEvents.push({ ...structuredClone(input), at: performance.now() });
          if (operation === 'scope.open') { scopes.set(input.scopeId, { mode: input.permissionMode, root: input.workspaceRoot }); return {}; }
          if (operation === 'scope.update') { const scope = scopes.get(input.scopeId); if (!scope) throw new Error('Missing fixture scope'); scope.mode = input.permissionMode; return {}; }
          if (operation === 'scope.call.open') {
            const scope = scopes.get(input.scopeId); if (!scope) throw new Error('Missing fixture scope');
            if (scope.mode === 'read-only' && !input.readOnly) throw new Error('Fixture read-only denied');
            const outside = input.paths?.some(item => item.write && !item.path.replaceAll('\\', '/').startsWith(scope.root.replaceAll('\\', '/') + '/'));
            const approvalRequired = scope.mode === 'workspace-write' && !input.readOnly && (outside || input.unconfined);
            permits.set(input.callId, { ...input, approved: !approvalRequired });
            return { approvalRequired, reason: approvalRequired ? '本次调用将写入工作区外的路径' : undefined };
          }
          if (operation === 'scope.call.approve') { const permit = permits.get(input.callId); if (!permit) throw new Error('Missing call permit'); permit.approved = true; return {}; }
          if (operation === 'scope.command.open') {
            const permit = permits.get(input.callId);
            if (!permit?.approved || permit.scopeId !== input.scopeId) throw new Error('Unapproved fixture native command');
            return { commandId: 'fixture-command-' + input.callId };
          }
          if (operation === 'scope.call.close') { permits.delete(input.callId); return {}; }
          if (operation === 'scope.close') { scopes.delete(input.scopeId); return {}; }
          return {};
        };
        window.fixtureWorkflowWrite = args => {
          const permit = permits.get(args.agentPermission?.callId);
          if (!permit?.approved || permit.scopeId !== args.agentPermission?.scopeId) throw new Error('Unapproved fixture native write');
          window.fixturePermissionEvents.push({ operation: 'native.write', callId: args.agentPermission.callId, path: args.filePath, at: performance.now() });
        };
      });
      const approval = page.getByRole('dialog', { name: '工具执行审批', exact: true });
      const writes = await page.evaluate(() => window.fixtureWrites?.length ?? 0);
      const outside = index => ({ name: 'save_text_file', arguments: { path: 'D:/fixture/outside-workflow/approval-' + index + '.txt', content: 'WORKFLOW_APPROVAL_' + index } });
      await replies([{ calls: [outside(1)] }, { text: 'WORKFLOW_PERMISSION_REJECTED' }]);
      await send('请写入所列测试文本，在工作区外的操作先等我批准。');
      await approval.waitFor();
      assert.equal(await page.evaluate(() => window.fixtureWrites?.length ?? 0), writes, 'waiting for approval cannot execute a native write');
      await screen('permission-waiting');
      await page.keyboard.press('Escape');
      await page.getByText('WORKFLOW_PERMISSION_REJECTED', { exact: true }).waitFor(); await idle();
      assert.equal(await page.evaluate(() => window.fixtureWrites?.length ?? 0), writes, 'Escape rejects the pending tool');
      await replies([{ calls: [outside(2), outside(3)] }, { text: 'WORKFLOW_PERMISSION_BATCH_FINISHED' }]);
      await send('请依次处理两个测试文本，每次工作区外写入都等我确认。');
      await approval.waitFor();
      await approval.getByRole('button', { name: '允许本次', exact: true }).click();
      await page.waitForFunction(writes => (window.fixtureWrites?.length ?? 0) === writes + 1, writes);
      await approval.waitFor();
      assert.match(await approval.textContent(), /approval-3/);
      assert.equal(await page.evaluate(() => window.fixtureWrites?.length ?? 0), writes + 1, 'one approval cannot grant a later call');
      await approval.getByRole('button', { name: '拒绝', exact: true }).click();
      await page.getByText('WORKFLOW_PERMISSION_BATCH_FINISHED', { exact: true }).waitFor(); await idle();
      assert.equal(await page.evaluate(() => window.fixtureWrites?.length ?? 0), writes + 1);
      const events = await page.evaluate(() => window.fixturePermissionEvents);
      const approved = events.filter(item => item.operation === 'scope.call.approve');
      assert.equal(approved.length, 1);
      const write = events.find(item => item.operation === 'native.write');
      assert.equal(write.callId, approved[0].callId);
      assert(events.findIndex(item => item.operation === 'scope.call.approve') < events.findIndex(item => item.operation === 'native.write'), 'approval reaches the permission scope before execution');
      assert(events.some(item => item.operation === 'scope.call.close' && item.callId === write.callId), 'per-call authority is closed after execution');
      await replies([{ calls: [outside(4)] }]);
      await send('请处理第三个测试文本，并等待我确认。');
      await approval.waitFor();
      const other = await createSession('等待审批时的其他会话');
      await approval.waitFor({ state: 'hidden' });
      assert.equal((await state()).id, other);
      await active(sessionId);
      await approval.waitFor();
      await approval.getByRole('button', { name: '停止任务', exact: true }).click();
      await idle(); await page.waitForTimeout(250);
      assert.equal(await page.evaluate(() => window.fixtureWrites?.length ?? 0), writes + 1, 'stopping a waiting call cannot write or grant a permit');
      evidence.push({ name: 'permission-call-order', events: await page.evaluate(() => window.fixturePermissionEvents) });
      await page.evaluate(() => { window.fixtureWorkflowRuntime = undefined; window.fixtureWorkflowWrite = undefined; });
    });
    let timelineSession;
    let timelineTreeId;
    let timelineLeafId;
    const timelinePanel = () => page.getByRole('dialog', { name: '任务时间线', exact: true });
    const openTimeline = async () => { if (!await timelinePanel().isVisible()) await menu('Timeline'); await timelinePanel().waitFor(); };
    const addTask = async ({ title, weight, status, parent }) => {
      await timelinePanel().getByRole('button', { name: '新增任务', exact: true }).click();
      const editor = page.getByRole('dialog', { name: '新增任务', exact: true });
      await editor.getByRole('textbox', { name: '任务名称', exact: true }).fill(title);
      await editor.getByRole('spinbutton', { name: '任务权重', exact: true }).fill(String(weight));
      await editor.getByRole('combobox', { name: '任务状态', exact: true }).selectOption(status);
      if (parent) await editor.getByRole('combobox', { name: '父任务', exact: true }).selectOption(parent);
      await editor.getByRole('button', { name: '保存任务', exact: true }).click();
      await editor.waitFor({ state: 'hidden' });
      return (await timeline()).view.trees.find(tree => tree.id === timelineTreeId).tasks.find(task => task.title === title).id;
    };
    await check('Timeline tree editing uses real hierarchy weights and preserves task history', async () => {
      timelineSession = await createSession('Timeline权重验收');
      const before = await requestCount();
      await openTimeline();
      await timelinePanel().getByRole('button', { name: '新建任务树', exact: true }).click();
      const editor = page.getByRole('dialog', { name: '新建任务树', exact: true });
      await editor.getByRole('textbox', { name: '任务名称', exact: true }).fill('WORKFLOW_TIMELINE_TREE');
      await editor.getByRole('textbox', { name: '任务说明', exact: true }).fill('权重和持久化验收');
      await editor.getByRole('button', { name: '保存任务', exact: true }).click();
      await editor.waitFor({ state: 'hidden' });
      timelineTreeId = (await timeline()).view.activeTreeId;
      const parent = await addTask({ title: 'WORKFLOW_GROUP', weight: 4, status: 'pending' });
      await addTask({ title: 'WORKFLOW_DONE', weight: 1, status: 'done', parent });
      timelineLeafId = await addTask({ title: 'WORKFLOW_ACTIVE', weight: 3, status: 'active', parent });
      const progress = timelinePanel().getByRole('progressbar', { name: 'WORKFLOW_GROUP 进度', exact: true });
      assert.equal(await progress.getAttribute('aria-valuenow'), '25', '1 completed unit / (1 + 3) weighted work is 25%');
      assert.equal(await page.evaluate(() => { const chat = window.fixtureChat.getState(); return window.fixtureTimeline.getTimelineProgress(chat.activeSessionId).progress; }), 0.25);
      assert((await timeline()).view.trees[0].tasks.every(task => task.history.length > 0), 'UI task changes retain revision history');
      await sameRequests(before, 'manual tree/task editing is metadata and does not send a chat task');
      await screen('timeline-weighted-tree');
      await timelinePanel().locator('.timeline-task-title').filter({ hasText: 'WORKFLOW_ACTIVE' }).click();
      const priority = timelinePanel().getByRole('button', { name: /^优先级:/ });
      await priority.click();
      await page.getByRole('menuitem', { name: /P1/ }).click();
      assert.equal((await timeline()).view.trees[0].tasks.find(task => task.id === timelineLeafId).priority, 'P1');
      await sameRequests(before, 'non-immediate priority selection does not accidentally send a user task');
      await screen('timeline-priority-details');
    });
    await check('Timeline discussions and pause controls reach the model and save acknowledged results', async () => {
      const panel = timelinePanel();
      await panel.getByRole('button', { name: '添加讨论', exact: true }).click();
      await panel.getByRole('textbox', { name: '添加讨论', exact: true }).fill('WORKFLOW_DISCUSSION：先说明剩余任务的验证方法');
      await replies([{ calls: [{ name: 'timeline_reply', arguments: { id: '$latest-timeline-discussion', text: 'WORKFLOW_DISCUSSION_REPLY：先回读再验证。' } }] }, { text: 'WORKFLOW_DISCUSSION_TURN_FINISHED' }]);
      await panel.getByRole('button', { name: '发送给智能体', exact: true }).click();
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return window.fixtureTimeline.getTimeline(chat.activeSessionId).view.annotations.at(-1)?.reply?.text.includes('WORKFLOW_DISCUSSION_REPLY'); });
      await idle();
      assert.match(await panel.textContent(), /WORKFLOW_DISCUSSION_REPLY/);
      const count = (await timeline()).view.annotations.length;
      await replies([{ defer: true, text: 'WORKFLOW_PAUSE_CURRENT_TURN' }, { calls: [{ name: 'timeline_tasks', arguments: { tree: timelineTreeId, tasks: [{ id: timelineLeafId, status: 'paused', note: 'WORKFLOW_PAUSE_ACK' }] } }, { name: 'timeline_reply', arguments: { id: '$latest-timeline-discussion', text: 'WORKFLOW_PAUSE_CONFIRMED' } }] }]);
      await send('WORKFLOW_PAUSE_CURRENT_TURN');
      await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
      await panel.getByRole('button', { name: '请求暂停', exact: true }).click();
      await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
      await page.waitForFunction(({ treeId, taskId }) => { const chat = window.fixtureChat.getState(); const timeline = window.fixtureTimeline.getTimeline(chat.activeSessionId); return timeline.view.trees.find(tree => tree.id === treeId)?.tasks.find(task => task.id === taskId)?.status === 'paused'; }, { treeId: timelineTreeId, taskId: timelineLeafId });
      await idle();
      const paused = await timeline();
      assert.equal(paused.view.annotations.length, count + 1, 'one pause click creates one durable control request');
      assert.equal(paused.view.annotations.at(-1).control.action, 'pause');
      assert.equal(paused.view.annotations.at(-1).control.delivery, 'accepted');
      assert.equal(paused.view.annotations.at(-1).control.outcome.status, 'applied');
      assert.equal(paused.view.annotations.at(-1).reply.text, 'WORKFLOW_PAUSE_CONFIRMED');
      await screen('timeline-discussion-pause');
      await replies([{ calls: [{ name: 'timeline_tasks', arguments: { tree: timelineTreeId, tasks: [{ id: timelineLeafId, status: 'active', note: 'WORKFLOW_RESUME_ACK' }] } }, { name: 'timeline_reply', arguments: { id: '$latest-timeline-discussion', text: 'WORKFLOW_RESUME_CONFIRMED' } }] }, { text: 'WORKFLOW_RESUME_TURN_FINISHED' }]);
      await panel.getByRole('button', { name: '请求继续', exact: true }).click();
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return window.fixtureTimeline.getTimeline(chat.activeSessionId).view.annotations.at(-1)?.reply?.text === 'WORKFLOW_RESUME_CONFIRMED'; });
      await idle();
      assert.equal((await timeline()).view.annotations.at(-1).control.outcome.status, 'applied');
      assert.equal((await timeline()).view.trees.find(tree => tree.id === timelineTreeId).tasks.find(task => task.id === timelineLeafId).status, 'active', 'the acknowledged resume changes the original task state');
      const busyRequests = await requestCount();
      await replies([
        { defer: true, text: 'WORKFLOW_BUSY_TURN_FINISHED' },
        { calls: [
          { name: 'timeline_tasks', arguments: { tree: timelineTreeId, tasks: [{ id: timelineLeafId, status: 'paused', note: 'WORKFLOW_BUSY_PAUSE_ACK' }] } },
          { name: 'timeline_reply', arguments: { id: '$latest-timeline-discussion', text: 'WORKFLOW_BUSY_PAUSE_CONFIRMED' } },
        ] },
      ]);
      await send('WORKFLOW_BUSY_NORMAL_TURN');
      await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
      assert.equal(await requestCount(), busyRequests + 1, 'the normal turn owns the only in-flight request before the pause is queued');
      const beforeBusyPause = (await timeline()).view.annotations.length;
      await panel.getByRole('button', { name: '请求暂停', exact: true }).click();
      const queuedPause = page.locator('[data-queue-dock]');
      await queuedPause.waitFor();
      assert.match(await queuedPause.textContent(), /请暂停这部分工作/);
      assert.equal(await requestCount(), busyRequests + 1, 'a busy Timeline pause is persisted and queued without a concurrent provider request');
      const pauseAnnotation = (await timeline()).view.annotations.at(-1);
      assert.equal((await timeline()).view.annotations.length, beforeBusyPause + 1);
      assert.equal(pauseAnnotation.control.action, 'pause');
      assert.equal(pauseAnnotation.control.delivery, 'accepted');
      await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return window.fixtureTimeline.getTimeline(chat.activeSessionId).view.annotations.at(-1)?.reply?.text === 'WORKFLOW_BUSY_PAUSE_CONFIRMED'; });
      await idle();
      assert.equal(await requestCount(), busyRequests + 2, 'the current answer is followed by one safe-boundary pause-tool turn');
      const busyPauseMessage = (await state()).messages.at(-1);
      assert.equal(busyPauseMessage.agentTrace.outcome, 'needs_input', 'the pause control concludes at the runner safe boundary without a redundant model-final call');
      assert.equal(busyPauseMessage.content, '任务已在安全边界暂停。可在 Timeline 中查看进度或继续任务。');
      const busyPauseCalls = busyPauseMessage.agentTrace.steps.flatMap(step => step.toolCalls);
      const busyPauseResults = busyPauseMessage.agentTrace.steps.flatMap(step => step.toolResults);
      assert.deepEqual(busyPauseCalls.map(call => call.name), ['timeline_tasks', 'timeline_reply']);
      assert(busyPauseResults.every(result => result.ok), 'both task-state metadata and its durable acknowledgement succeeded');
      assert.match(JSON.stringify((await timeline()).view.trees.find(tree => tree.id === timelineTreeId).tasks.find(task => task.id === timelineLeafId).history), /WORKFLOW_BUSY_PAUSE_ACK/);
      const pausePromptRequest = await page.evaluate(() => window.fixtureRequests.at(-1));
      assert.match(JSON.stringify(pausePromptRequest.messages), /请暂停这部分工作/ , 'the next safe run receives the retained Timeline control prompt');
      assert.equal((await timeline()).view.annotations.at(-1).control.outcome.status, 'applied');
      assert.equal((await timeline()).view.trees.find(tree => tree.id === timelineTreeId).tasks.find(task => task.id === timelineLeafId).status, 'paused');
      await screen('timeline-busy-pause-delivered');
      const stopRequests = await requestCount();
      await replies([{ defer: true, text: 'WORKFLOW_STOP_CURRENT_TURN' }]);
      await send('WORKFLOW_STOP_CURRENT_TURN');
      await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
      await panel.getByRole('button', { name: '请求继续', exact: true }).click();
      const queuedResume = page.locator('[data-queue-dock]');
      await queuedResume.waitFor();
      assert.match(await queuedResume.textContent(), /请继续这部分工作/);
      assert.equal(await requestCount(), stopRequests + 1, 'a queued control remains deferred while its predecessor is running');
      assert.equal((await timeline()).view.annotations.at(-1).control.action, 'resume');
      await page.getByRole('button', { name: '停止生成', exact: true }).click();
      await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
      await idle(); await page.waitForTimeout(350);
      assert.equal(await requestCount(), stopRequests + 1, 'Stop must not auto-start a queued Timeline control');
      assert.equal(await queuedResume.isVisible(), true, 'an aborted run retains the workflow prompt for manual resend');
      assert.equal(await queuedResume.getByRole('button', { name: '发送排队消息', exact: true }).isEnabled(), true, 'the user can manually resend after Stop');
      assert.equal((await timeline()).view.annotations.at(-1).control.delivery, 'accepted');
      assert.equal((await timeline()).view.trees.find(tree => tree.id === timelineTreeId).tasks.find(task => task.id === timelineLeafId).status, 'paused');
      evidence.push({ name: 'busy-timeline-pause-queue', requests: await requestCount(), pending: await queuedResume.textContent(), pausePromptRequest });
      await screen('timeline-busy-stop-retains-queue');
      const pendingControl = (await timeline()).view.annotations.at(-1);
      const annotationsBeforeRetry = (await timeline()).view.annotations.length;
      const beforeRetry = await requestCount();
      const retryResume = panel.locator('[data-action=resume][data-retry=true]');
      assert.equal(await retryResume.isEnabled(), true, 'Stop makes the pending Timeline control immediately retryable without a two-minute wait');
      await replies([{ defer: true, calls: [
        { name: 'timeline_tasks', arguments: { tree: timelineTreeId, tasks: [{ id: timelineLeafId, status: 'active', note: 'WORKFLOW_STOP_RETRY_ACK' }] } },
        { name: 'timeline_reply', arguments: { id: '$latest-timeline-discussion', text: 'WORKFLOW_STOP_RETRY_CONFIRMED' } },
      ] }, { text: 'WORKFLOW_STOP_RETRY_FINISHED' }]);
      await retryResume.evaluate(node => { node.click(); node.click(); });
      await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
      assert.equal((await timeline()).view.annotations.length, annotationsBeforeRetry, 'retry reuses the saved control instead of creating a second discussion');
      assert.equal((await timeline()).view.annotations.at(-1).id, pendingControl.id);
      assert.equal(await requestCount(), beforeRetry + 1, 'repeated retry clicks unlock the retained queue and admit exactly one model run');
      assert.equal(await queuedResume.isVisible(), false, 'the accepted retry consumes its original queued occurrence');
      await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return window.fixtureTimeline.getTimeline(chat.activeSessionId).view.annotations.at(-1)?.reply?.text === 'WORKFLOW_STOP_RETRY_CONFIRMED'; });
      await idle();
      await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });
      await page.waitForTimeout(250);
      assert.equal(await requestCount(), beforeRetry + 2, 'the retry performs its task update and one final answer without another queued copy');
      assert.equal((await timeline()).view.annotations.at(-1).control.outcome.status, 'applied');
      assert.equal((await timeline()).view.annotations.at(-1).control.delivery, 'accepted');
      await screen('timeline-stop-retry-once');
    });
    await check('Timeline checkpoint export/import is a reviewed, repeatable local action', async () => {
      const panel = timelinePanel();
      await panel.locator('[data-detail-back]').click();
      const requests = await requestCount();
      await panel.getByRole('button', { name: '任务树操作', exact: true }).click();
      const downloadPending = page.waitForEvent('download');
      await page.getByRole('menuitem', { name: '导出任务树', exact: true }).click();
      const download = await downloadPending;
      assert.equal(download.suggestedFilename(), 'WORKFLOW_TIMELINE_TREE.timeline.json');
      const stream = await download.createReadStream(); const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      const buffer = Buffer.concat(chunks); const checkpoint = JSON.parse(buffer.toString('utf8'));
      assert.match(JSON.stringify(checkpoint), /dsh-timeline-tree/);
      assert.match(JSON.stringify(checkpoint), /WORKFLOW_DISCUSSION_REPLY/);
      await download.delete();
      const trees = (await timeline()).view.trees.length;
      const importFile = async bytes => {
        await panel.getByRole('button', { name: '任务树操作', exact: true }).click();
        await page.getByRole('menuitem', { name: '导入任务树', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: '导入任务树', exact: true });
        await dialog.locator('input[type=file]').setInputFiles({ name: 'saved.timeline.json', mimeType: 'application/json', buffer: bytes });
        return dialog;
      };
      const reviewed = await importFile(buffer);
      await reviewed.getByText('WORKFLOW_TIMELINE_TREE', { exact: true }).waitFor();
      const proceed = reviewed.getByRole('checkbox', { name: '导入后让智能体接着做（会在对话里发一条消息）', exact: true });
      await proceed.uncheck();
      await reviewed.getByRole('button', { name: '导入任务树', exact: true }).click();
      await reviewed.waitFor({ state: 'hidden' });
      assert.equal((await timeline()).view.trees.length, trees + 1);
      const repeated = await importFile(buffer);
      await repeated.getByText('WORKFLOW_TIMELINE_TREE', { exact: true }).waitFor();
      await repeated.getByRole('checkbox', { name: '导入后让智能体接着做（会在对话里发一条消息）', exact: true }).uncheck();
      await repeated.getByRole('button', { name: '导入任务树', exact: true }).click();
      await repeated.waitFor({ state: 'hidden' });
      assert.equal((await timeline()).view.trees.length, trees + 1, 'same checkpoint import is idempotent until a copy is explicitly chosen');
      const malformed = await importFile(Buffer.from('{"bad":true}'));
      await malformed.getByRole('alert').waitFor();
      assert.equal(await malformed.getByRole('button', { name: '导入任务树', exact: true }).isEnabled(), false);
      await malformed.getByRole('button', { name: '取消', exact: true }).last().click();
      assert.equal((await timeline()).view.trees.length, trees + 1, 'invalid imports do not mutate the saved tree');
      await sameRequests(requests, 'export and import with continue unchecked never send a user task');
      evidence.push({ name: 'checkpoint-export', bytes: buffer.length, checkpoint });
      await screen('timeline-imported');
    });
    await check('Timeline reports are opt-in, configurable and explicitly generated', async () => {
      const panel = timelinePanel();
      assert.equal((await timeline()).settings.reportsEnabled, false, 'automatic reports default to off');
      await panel.getByRole('tab', { name: /^报告(?:\s+\d+)?$/ }).click();
      await panel.locator('summary').filter({ hasText: '报告设置' }).click();
      const reportSwitch = panel.getByRole('checkbox', { name: '启用自动报告', exact: true });
      assert.equal(await reportSwitch.isChecked(), false);
      await reportSwitch.check();
      await panel.getByRole('spinbutton', { name: '报告间隔（分钟）', exact: true }).fill('1');
      await panel.getByRole('spinbutton', { name: '第 2 层倍数', exact: true }).fill('2');
      await panel.getByRole('spinbutton', { name: '第 3 层倍数', exact: true }).fill('3');
      const requests = await requestCount();
      await panel.getByRole('button', { name: '保存报告设置', exact: true }).click();
      assert.deepEqual((await timeline()).settings.rollupFactors, [2, 3]);
      assert.equal((await timeline()).settings.intervalMs, 60000);
      assert.equal((await timeline()).settings.reportsEnabled, true);
      await sameRequests(requests, 'saving report preferences alone cannot run the model');
      await reportSwitch.uncheck();
      await panel.getByRole('button', { name: '保存报告设置', exact: true }).click();
      await page.evaluate(() => { const chat = window.fixtureChat.getState(), id = chat.activeSessionId; const at = Date.now(); window.fixtureTimelineReports.recordTimelineActivity(id, { running: true, at: at - 100 }); window.fixtureTimelineReports.recordTimelineActivity(id, { running: false, at }); });
      const summary = { progress: ['WORKFLOW_REPORT_PROGRESS'], uncertainties: ['WORKFLOW_REPORT_QUESTION'], userActions: ['WORKFLOW_REPORT_ACTION'] };
      await replies([{ text: JSON.stringify(summary) }]);
      const previous = (await timeline()).view.reports.length;
      await panel.getByRole('button', { name: '生成报告', exact: true }).click();
      await page.waitForFunction(previous => { const chat = window.fixtureChat.getState(); return window.fixtureTimeline.getTimeline(chat.activeSessionId).view.reports.length > previous; }, previous);
      const report = (await timeline()).view.reports.at(-1);
      assert.deepEqual(report.summary, summary);
      assert.equal(report.source, 'model');
      await sameRequests(requests + 1, 'explicit report generation makes exactly one summary model request');
      assert.equal((await timeline()).settings.reportsEnabled, false, 'manual report generation does not re-enable the scheduler');
      await screen('timeline-report');
    });
    await check('workflow, Timeline and permissions survive reload while goal authority is disarmed', async () => {
      await timelinePanel().getByRole('button', { name: '关闭时间线', exact: true }).press('Enter');
      await page.evaluate(() => {
        const chat = window.fixtureChat.getState(), id = chat.activeSessionId;
        window.fixtureWorkflow.createGoal(id, { objective: 'WORKFLOW_RELOAD_GOAL', maxGoalRounds: 4 });
        window.fixtureWorkflow.stopGoalContinuation(id);
        window.fixtureWorkflow.enterPlanMode(id);
        window.fixtureWorkflow.submitPlan(id, '# WORKFLOW_LONG_PLAN\n\n' + Array.from({ length: 80 }, (_, index) => (index + 1) + '. ' + '核对约束、保存结果并执行验证。'.repeat(12)).join('\n'));
      });
      const plan = page.getByRole('dialog', { name: '规划模式', exact: true });
      await plan.waitFor();
      await plan.getByRole('button', { name: '关闭', exact: true }).click();
      const saved = await state();
      await page.evaluate(() => window.fixtureFlushChat());
      await boot();
      await page.waitForFunction(id => window.fixtureChat.getState().activeSessionId === id, timelineSession);
      const restored = await state();
      assert.deepEqual(restored.workflow, saved.workflow);
      assert.deepEqual(restored.timeline, saved.timeline);
      assert.equal(restored.permissionMode, saved.permissionMode);
      assert.equal(await page.evaluate(() => window.fixtureSettings.getState().defaultPermissionMode), 'read-only');
      assert.equal(await page.evaluate(() => window.fixtureWorkflow.getGoalActivation(window.fixtureChat.getState().activeSessionId)), 'disarmed');
      await page.waitForTimeout(300);
      await sameRequests(0, 'reloading a durable active goal cannot grant process-local continuation authority');
      await plan.waitFor();
      await plan.getByRole('button', { name: '关闭', exact: true }).click();
      await menu('目标');
      const goal = page.getByRole('dialog', { name: '目标', exact: true });
      await goal.waitFor();
      const other = await createSession('工作流切换清理验收');
      await goal.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('[data-goal-bar]').count(), 0, 'the new session never inherits another goal');
      assert.equal((await workflow()).plan.phase, 'off', 'the new session never inherits another plan');
      assert.equal((await timeline()).view.trees.length, 0, 'the new session never inherits another task tree');
      assert.equal((await state()).id, other);
      await active(timelineSession);
      if (await plan.isVisible()) await plan.getByRole('button', { name: '关闭', exact: true }).click();
      await sameRequests(0, 'switching away and back does not resume an imported goal or execute a pending plan');
      await screen('restored-disarmed');
    });
    await check('goal, plan, permission and Timeline surfaces fit both themes and narrow windows', async () => {
      const before = await requestCount();
      for (const theme of ['light', 'dark']) {
        await page.evaluate(theme => window.fixtureSettings.getState().setTheme(theme), theme);
        for (const width of [1366, 960, 640]) {
          await page.setViewportSize({ width, height: 680 });
          await menu('目标');
          const goal = page.getByRole('dialog', { name: '目标', exact: true });
          await goal.waitFor();
          const goalBox = await bounds(goal, 'goal dialog ' + theme + '/' + width);
          const goalFooter = await bounds(goal.locator('.workflow-dialog-footer'), 'goal footer ' + theme + '/' + width);
          await goal.getByRole('spinbutton', { name: '自动继续轮次上限', exact: true }).fill('0');
          assert.equal(await goal.getByRole('button', { name: '保存目标', exact: true }).isEnabled(), false, 'invalid round cap cannot be saved');
          for (let index = 0; index < 10; index++) await page.keyboard.press('Tab');
          assert.equal(await goal.evaluate(node => node.contains(document.activeElement)), true, 'goal editor traps keyboard focus');
          await screen('goal-' + theme + '-' + width);
          await page.keyboard.press('Escape');
          await goal.waitFor({ state: 'hidden' });
          await menu('计划');
          const plan = page.getByRole('dialog', { name: '规划模式', exact: true });
          await plan.waitFor();
          const planBox = await bounds(plan, 'plan dialog ' + theme + '/' + width);
          const planFooter = await bounds(plan.locator('.workflow-dialog-footer'), 'plan footer ' + theme + '/' + width);
          const body = await plan.locator('.workflow-dialog-body').evaluate(node => ({ height: node.clientHeight, scrollHeight: node.scrollHeight }));
          assert(body.scrollHeight > body.height, 'long plans scroll within the dialog body');
          assert(planFooter.y + planFooter.height <= planBox.y + planBox.height + 1, 'long plan body cannot hide the approval footer');
          await screen('plan-' + theme + '-' + width);
          await page.keyboard.press('Escape');
          await plan.waitFor({ state: 'hidden' });
          await openTimeline();
          await timelinePanel().getByRole('tab', { name: '任务树', exact: true }).click();
          const treeBox = await bounds(timelinePanel(), 'Timeline panel ' + theme + '/' + width);
          await screen('timeline-' + theme + '-' + width);
          await timelinePanel().getByRole('button', { name: '关闭时间线', exact: true }).press('Enter');
          await page.getByRole('button', { name: '会话权限', exact: true }).click();
          const permissionBox = await bounds(page.getByRole('menu', { name: '会话权限', exact: true }), 'permission menu ' + theme + '/' + width);
          await screen('permission-' + theme + '-' + width);
          await page.keyboard.press('Escape');
          evidence.push({ name: 'geometry', theme, width, goal: goalBox, goalFooter, plan: planBox, planFooter, timeline: treeBox, permission: permissionBox });
          assert.equal(await page.locator('[title]').count(), 0, 'new workflow surfaces keep accessible labels instead of native title tooltips');
        }
      }
      await sameRequests(before, 'theme, geometry and read-only review interactions never execute work');
      await page.setViewportSize(viewport);
    });
    await check('slash entry commands open the same UI and only an explicit goal body starts work', async () => {
      await createSession('斜杠工作流入口验收');
      const before = await requestCount();
      for (const [command, dialogName] of [['/goal', '目标'], ['/plan', '规划模式']]) {
        await send(command);
        const dialog = page.getByRole('dialog', { name: dialogName, exact: true });
        await dialog.waitFor();
        await sameRequests(before, 'opening ' + command + ' does not call the model');
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        assert.equal(await input().inputValue(), '', 'a slash entry is consumed as a command, not sent as chat');
      }
      await send('/timeline');
      await timelinePanel().waitFor();
      await sameRequests(before, 'opening /timeline does not call the model');
      await timelinePanel().getByRole('button', { name: '关闭时间线', exact: true }).press('Enter');
      await replies([{ defer: true, text: 'WORKFLOW_SLASH_GOAL_INITIAL' }]);
      await send('/goal WORKFLOW_SLASH_GOAL_BODY');
      await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
      assert.equal((await workflow()).goal.objective, 'WORKFLOW_SLASH_GOAL_BODY');
      assert.equal((await workflow()).goal.roundsStarted, 0);
      await page.getByRole('button', { name: '停止生成', exact: true }).click();
      await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
      await idle(); await page.waitForTimeout(250);
      await sameRequests(before + 1, 'stopping a slash goal prevents automatic continuation');
      assert.equal(await page.evaluate(() => window.fixtureWorkflow.getGoalActivation(window.fixtureChat.getState().activeSessionId)), 'disarmed');
      assert.equal((await state()).messages.filter(message => message.role === 'user').at(-1).content, 'WORKFLOW_SLASH_GOAL_BODY');
      await screen('slash-entries');
    });
    for (const direction of ['tree-to-leaf', 'leaf-to-tree']) await check('overlapping Timeline retry preserves the original ' + direction + ' control', async () => {
      const sid = await createSession('时间线跨范围重试 ' + direction);
      const tree = await page.evaluate(sid => { const tree = window.fixtureTimeline.createTimelineTree(sid, { title: 'WORKFLOW_OVERLAP_' + sid }); window.fixtureTimeline.applyTimelinePatch(sid, { tree: tree.id, tasks: [{ id: 'overlap-leaf', title: 'WORKFLOW_OVERLAP_LEAF', status: 'paused', note: '等待用户显式继续' }] }); return tree.id; }, sid);
      await openTimeline();
      const panel = timelinePanel();
      if (direction === 'leaf-to-tree') await panel.locator('.timeline-task-title').filter({ hasText: 'WORKFLOW_OVERLAP_LEAF' }).click();
      const before = await requestCount();
      await replies([{ defer: true, text: 'WORKFLOW_OVERLAP_PREDECESSOR' }]);
      await send('WORKFLOW_OVERLAP_PREDECESSOR');
      await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
      await panel.locator(direction === 'tree-to-leaf' ? '.timeline-playback' : '.timeline-task-controls [data-action=resume]').click();
      const originalControl = (await timeline()).view.annotations.at(-1);
      assert.equal(originalControl.target.kind, direction === 'tree-to-leaf' ? 'tree' : 'task');
      await page.getByRole('button', { name: '停止生成', exact: true }).click();
      await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
      await idle();
      await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });
      await sameRequests(before + 1, 'Stop keeps the overlapping control queued without restarting it');
      if (direction === 'tree-to-leaf') await panel.locator('.timeline-task-title').filter({ hasText: 'WORKFLOW_OVERLAP_LEAF' }).click();
      else await panel.locator('[data-detail-back]').click();
      const retry = panel.locator(direction === 'tree-to-leaf' ? '.timeline-task-controls [data-action=resume][data-retry=true]' : '.timeline-playback[data-retry=true]');
      assert.equal(await retry.isEnabled(), true);
      await replies([{ defer: true, calls: [
        { name: 'timeline_tasks', arguments: { tree, tasks: [{ id: 'overlap-leaf', status: 'active', note: 'WORKFLOW_OVERLAP_RETRY_APPLIED' }] } },
        { name: 'timeline_reply', arguments: { id: '$latest-timeline-discussion', text: 'WORKFLOW_OVERLAP_RETRY_CONFIRMED' } },
      ] }, { text: 'WORKFLOW_OVERLAP_RETRY_FINISHED' }]);
      await retry.evaluate(node => { node.click(); node.click(); });
      await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
      assert.equal((await timeline()).view.annotations.length, 1, 'overlapping retry reuses its authorized request instead of conflicting with a new note');
      assert.equal((await timeline()).view.annotations[0].id, originalControl.id);
      assert.deepEqual((await timeline()).view.annotations[0].target, originalControl.target, 'retry keeps the original authorized scope');
      await sameRequests(before + 2, 'both scope directions admit one resumed request without concurrent copies');
      await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return window.fixtureTimeline.getTimeline(chat.activeSessionId).view.annotations[0]?.reply?.text === 'WORKFLOW_OVERLAP_RETRY_CONFIRMED'; });
      await idle();
      await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });
      await sameRequests(before + 3, 'overlapping retries finish once with no retained queue duplicate');
      assert.equal((await timeline()).view.annotations[0].control.outcome.status, 'applied');
      assert.equal(await page.locator('[data-queue-dock]').isVisible(), false);
      await screen('timeline-overlap-' + direction);
      await panel.getByRole('button', { name: '关闭时间线', exact: true }).press('Enter');
    });
    for (const action of ['cancel', 'stop']) await check('Timeline wake cannot escape Stop after ' + action + ' during final history seal', async () => {
      const sid = await createSession('时间线停止边界 ' + action);
      await page.evaluate(sid => {
        const tree = window.fixtureTimeline.createTimelineTree(sid, { title: 'WORKFLOW_STOP_SEAL_' + sid });
        window.fixtureTimeline.applyTimelinePatch(sid, { tree: tree.id, tasks: [{ id: 'seal-leaf', title: 'WORKFLOW_SEAL_LEAF', status: 'paused', note: '等待用户继续' }] });
        window.fixtureWorkflowBusyBehavior = window.fixtureSettings.getState().busyEnterBehavior;
        window.fixtureSettings.setState({ busyEnterBehavior: 'queue' });
        window.fixtureWorkflowHistoryInvoke = window.fixtureHistory.invoke;
        window.fixtureWorkflowSealHeld = false;
        window.fixtureHistory.invoke = (command, args) => {
          if (command === 'session_history_seal' && !window.fixtureWorkflowSealHeld) {
            window.fixtureWorkflowSealHeld = true;
            return new Promise((resolve, reject) => { window.fixtureWorkflowSealRelease = () => window.fixtureWorkflowHistoryInvoke(command, args).then(resolve, reject); });
          }
          return window.fixtureWorkflowHistoryInvoke(command, args);
        };
      }, sid);
      await openTimeline();
      const before = await requestCount();
      try {
        await replies([{ defer: true, text: 'WORKFLOW_STOP_SEAL_PREDECESSOR' }]);
        await send('WORKFLOW_STOP_SEAL_PREDECESSOR');
        await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
        await send('WORKFLOW_ORDINARY_QUEUE_MUST_STAY_BLOCKED');
        const queue = page.locator('[data-queue-dock]');
        await queue.waitFor();
        await page.getByRole('button', { name: '停止生成', exact: true }).click();
        await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
        await page.waitForFunction(() => typeof window.fixtureWorkflowSealRelease === 'function');
        await timelinePanel().locator('.timeline-playback').click();
        await queue.getByRole('button', { name: '2 条排队消息', exact: true }).click();
        assert.equal(await queue.locator('[data-queue-id]').count(), 2);
        await sameRequests(before + 1, 'a Timeline click during final persistence queues behind the stopped owner');
        if (action === 'cancel') await queue.locator('[data-queue-id]').filter({ hasText: '请继续这部分工作' }).getByRole('button', { name: '取消排队消息', exact: true }).click();
        else await page.getByRole('button', { name: '停止生成', exact: true }).click();
        await page.evaluate(() => { const release = window.fixtureWorkflowSealRelease; window.fixtureWorkflowSealRelease = undefined; return release(); });
        await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });
        await page.waitForTimeout(300);
        await sameRequests(before + 1, action === 'cancel' ? 'cancelling the explicit Timeline wake leaves the old ordinary queue blocked' : 'a newer Stop revokes the pending Timeline wake');
        assert.match(await queue.textContent(), /WORKFLOW_ORDINARY_QUEUE_MUST_STAY_BLOCKED/);
        assert.equal(await queue.locator('[data-queue-id]').count(), action === 'cancel' ? 1 : 2);
        await screen('timeline-seal-' + action + '-keeps-queue');
        if (action === 'stop') { const expand = queue.getByRole('button', { name: '2 条排队消息', exact: true }); if (await expand.getAttribute('aria-expanded') === 'false') await expand.click(); }
        while (await queue.locator('[data-queue-id]').count()) await queue.getByRole('button', { name: '取消排队消息', exact: true }).first().click();
      } finally {
        await page.evaluate(async () => {
          window.fixtureHistory.invoke = window.fixtureWorkflowHistoryInvoke;
          window.fixtureSettings.setState({ busyEnterBehavior: window.fixtureWorkflowBusyBehavior });
          if (window.fixtureWorkflowSealRelease) await window.fixtureWorkflowSealRelease();
          delete window.fixtureWorkflowHistoryInvoke; delete window.fixtureWorkflowBusyBehavior; delete window.fixtureWorkflowSealRelease; delete window.fixtureWorkflowSealHeld;
        });
      }
      await timelinePanel().getByRole('button', { name: '关闭时间线', exact: true }).press('Enter');
    });
    await check('Stop during the accepted placeholder storage flush never starts the provider', async () => {
      const sid = await createSession('时间线已接收存储中停止验收');
      await page.evaluate(async sid => {
        const tree = window.fixtureTimeline.createTimelineTree(sid, { title: 'WORKFLOW_ACCEPTED_FLUSH_STOP' });
        window.fixtureTimeline.applyTimelinePatch(sid, { tree: tree.id, tasks: [{ id: 'flush-stop', title: 'WORKFLOW_FLUSH_STOP_LEAF', status: 'paused', note: '等待用户继续' }] });
        await window.fixtureFlushChat();
        const gate = { put: IDBObjectStore.prototype.put, complete: Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete'), transaction: null, held: false };
        window.fixtureWorkflowStorageGate = gate;
        IDBObjectStore.prototype.put = function(value, key) {
          if (!gate.transaction && key === 'eaicoding-chat-session:' + sid && typeof value === 'string' && JSON.parse(value).messages.some(message => message.role === 'assistant' && message.isStreaming)) gate.transaction = this.transaction;
          return gate.put.apply(this, arguments);
        };
        Object.defineProperty(IDBTransaction.prototype, 'oncomplete', { ...gate.complete, set(handler) {
          gate.complete.set.call(this, typeof handler !== 'function' ? handler : function(event) {
            if (this === gate.transaction && !gate.held) { gate.held = true; window.fixtureWorkflowStorageRelease = () => handler.call(this, event); }
            else handler.call(this, event);
          });
        } });
      }, sid);
      await openTimeline();
      const before = await requestCount();
      try {
        await timelinePanel().locator('.timeline-playback').click();
        await page.waitForFunction(() => typeof window.fixtureWorkflowStorageRelease === 'function');
        await sameRequests(before, 'the admitted placeholder is durable before the first provider call');
        assert.equal((await timeline()).view.annotations[0].control.delivery, 'accepted');
        assert((await state()).messages.some(message => message.role === 'assistant' && message.isStreaming), 'the flush gate holds the real accepted assistant placeholder');
        await page.getByRole('button', { name: '停止生成', exact: true }).click();
        await page.evaluate(() => { const release = window.fixtureWorkflowStorageRelease; window.fixtureWorkflowStorageRelease = undefined; release(); });
        await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });
        await idle();
        await page.waitForTimeout(250);
        await sameRequests(before, 'Stop during the storage await cancels admission before provider startup');
        assert((await state()).messages.every(message => !message.isStreaming), 'cancelled preparation removes the orphan streaming placeholder');
        assert.equal(await timelinePanel().locator('.timeline-playback').isEnabled(), true, 'cancelled preparation releases the busy owner');
        await screen('timeline-stop-before-provider');
      } finally {
        await page.evaluate(() => {
          const gate = window.fixtureWorkflowStorageGate;
          IDBObjectStore.prototype.put = gate.put; Object.defineProperty(IDBTransaction.prototype, 'oncomplete', gate.complete);
          if (window.fixtureWorkflowStorageRelease) window.fixtureWorkflowStorageRelease();
          delete window.fixtureWorkflowStorageGate; delete window.fixtureWorkflowStorageRelease;
        });
      }
      await timelinePanel().getByRole('button', { name: '关闭时间线', exact: true }).press('Enter');
    });
    await check('a newer goal pause supersedes Timeline resume still preparing model configuration', async () => {
      const sid = await createSession('时间线准备时保留较新暂停验收');
      await page.evaluate(sid => { const tree = window.fixtureTimeline.createTimelineTree(sid, { title: 'WORKFLOW_STALE_GOAL_RESUME' }); window.fixtureTimeline.applyTimelinePatch(sid, { tree: tree.id, tasks: [{ id: 'stale-resume', title: '保留较新的用户暂停', status: 'paused', note: '等待继续' }] }); window.fixtureWorkflow.createGoal(sid, { objective: 'WORKFLOW_NEW_PAUSE_WINS', maxGoalRounds: 4 }); window.fixtureWorkflow.stopGoalContinuation(sid); }, sid);
      await openTimeline();
      const before = await requestCount();
      await page.evaluate(() => {
        window.fixtureWorkflowOriginalResolve = window.fixtureSettings.getState().resolveLLMConfig;
        window.fixtureWorkflowConfigReads = 0;
        window.fixtureSettings.setState({ resolveLLMConfig: () => { window.fixtureWorkflowConfigReads++; return new Promise(resolve => { window.fixtureWorkflowConfigRelease = async () => resolve(await window.fixtureWorkflowOriginalResolve()); }); } });
      });
      try {
        await timelinePanel().locator('.timeline-playback').click();
        await page.waitForFunction(() => typeof window.fixtureWorkflowConfigRelease === 'function');
        await page.evaluate(sid => window.fixtureWorkflow.pauseGoal(sid), sid);
        const pausedGoal = (await workflow()).goal;
        assert.equal(pausedGoal.phase, 'paused');
        await page.evaluate(() => { const release = window.fixtureWorkflowConfigRelease; window.fixtureWorkflowConfigRelease = undefined; return release(); });
        await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });
        assert.deepEqual((await workflow()).goal, pausedGoal, 'a stale Timeline admission cannot overwrite the newer pause revision');
        assert.equal(await page.evaluate(sid => window.fixtureWorkflow.getGoalActivation(sid), sid), 'disarmed');
        const prepareCheckpoints = await page.evaluate(sid => window.fixtureHistory.calls.filter(call => call.sessionId === sid && call.command === 'session_history_checkpoint').length, sid);
        await page.waitForTimeout(250);
        assert.equal(await page.evaluate(() => window.fixtureWorkflowConfigReads), 1, 'superseded configuration admission cannot repeatedly prepare itself');
        assert.equal(await page.evaluate(sid => window.fixtureHistory.calls.filter(call => call.sessionId === sid && call.command === 'session_history_checkpoint').length, sid), prepareCheckpoints, 'superseded admission cannot create a repeated checkpoint loop');
        await sameRequests(before, 'superseded resume never reaches the provider or starts an automatic round');
        assert.equal((await state()).messages.length, 0);
        assert.equal((await timeline()).view.annotations.length, 1);
        assert.equal((await timeline()).view.annotations[0].control.delivery, 'unknown');
        await screen('timeline-newer-goal-pause-wins');
      } finally {
        await page.evaluate(() => { window.fixtureSettings.setState({ resolveLLMConfig: window.fixtureWorkflowOriginalResolve }); delete window.fixtureWorkflowOriginalResolve; delete window.fixtureWorkflowConfigRelease; delete window.fixtureWorkflowConfigReads; });
      }
      await timelinePanel().getByRole('button', { name: '关闭时间线', exact: true }).press('Enter');
    });
    await check('whole-tree playback restarts a failed run and rearms bounded automatic goal work', async () => {
      const sid = await createSession('时间线失败后整树继续验收');
      const tree = await page.evaluate(sid => {
        const tree = window.fixtureTimeline.createTimelineTree(sid, { title: 'WORKFLOW_FAILURE_RESUME_TREE' });
        window.fixtureTimeline.applyTimelinePatch(sid, { tree: tree.id, tasks: [{ id: 'recover-failure', title: '恢复失败任务', status: 'active' }] });
        window.fixtureWorkflow.createGoal(sid, { objective: 'WORKFLOW_FAILURE_RESUME_GOAL', maxGoalRounds: 4 });
        window.fixtureWorkflow.stopGoalContinuation(sid);
        return tree.id;
      }, sid);
      const before = await requestCount();
      await replies([{ status: 401, text: 'WORKFLOW_FIXTURE_PROVIDER_FAILURE' }]);
      await send('WORKFLOW_FAIL_BEFORE_TIMELINE_RESUME');
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return chat.sessions.find(item => item.id === chat.activeSessionId)?.messages.some(message => message.agentTrace?.outcome === 'error'); });
      await idle();
      await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });
      await sameRequests(before + 1, 'a permanent provider failure produces one failed request and no automatic retry');
      assert.equal(await page.evaluate(sid => window.fixtureWorkflow.getGoalActivation(sid), sid), 'disarmed');
      const failedGoal = (await workflow()).goal;
      await openTimeline();
      const playback = timelinePanel().locator('.timeline-playback');
      assert.equal(await playback.getAttribute('data-action'), 'resume', 'idle active work offers Continue after the failure');
      assert.equal(await playback.isEnabled(), true);
      await replies([
        { defer: true, text: 'WORKFLOW_FAILURE_RESUMED_HUMAN' },
        { calls: [
          { name: 'timeline_tasks', arguments: { tree, tasks: [{ id: 'recover-failure', status: 'done', note: 'WORKFLOW_FAILURE_RECOVERY_VERIFIED' }] } },
          { name: 'update_goal', arguments: { goal_id: '$current-goal', revision: 1, action: 'complete' } },
        ] },
        { text: 'WORKFLOW_FAILURE_GOAL_COMPLETE' },
      ]);
      await playback.evaluate(node => { node.click(); node.click(); });
      await page.waitForFunction(() => typeof window.fixtureWorkflowRelease === 'function');
      const resumedGoal = (await workflow()).goal;
      assert.equal(resumedGoal.phase, 'active');
      assert(resumedGoal.revision > failedGoal.revision, 'the explicit tree continuation records a new goal activation revision');
      assert.equal(await page.evaluate(sid => window.fixtureWorkflow.getGoalActivation(sid), sid), 'armed');
      await sameRequests(before + 2, 'one tree click admits one resumed human round, including rapid repeated clicks');
      assert.equal((await timeline()).view.annotations.length, 1);
      assert.equal((await timeline()).view.annotations[0].control.delivery, 'accepted');
      await page.evaluate(() => { const release = window.fixtureWorkflowRelease; window.fixtureWorkflowRelease = undefined; release(); });
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return window.fixtureWorkflow.getSessionWorkflow(chat.activeSessionId).goal?.phase === 'complete'; });
      await idle();
      await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });
      const completedRequests = await requestCount();
      assert(completedRequests >= before + 3 && completedRequests <= before + 4, 'the resumed human turn is followed by one automatic tool round and at most one closing response');
      assert.equal((await workflow()).goal.roundsStarted, 1, 'whole-tree continuation restores actual automatic scheduling');
      assert.equal(await page.evaluate(sid => window.fixtureWorkflow.getGoalActivation(sid), sid), 'disarmed');
      assert.equal((await timeline()).view.trees.find(item => item.id === tree).tasks[0].status, 'done');
      const results = (await state()).messages.flatMap(message => message.agentTrace?.steps.flatMap(step => step.toolResults) ?? []);
      assert(results.some(result => result.toolName === 'update_goal' && result.ok), 'a real model tool completes the goal through its exact admitted round');
      assert(results.filter(result => result.toolName === 'timeline_tasks' || result.toolName === 'update_goal').every(result => result.ok));
      await page.waitForTimeout(300);
      await sameRequests(completedRequests, 'completed goal cannot spawn an unbounded continuation loop');
      evidence.push({ name: 'failed-tree-resume-goal-round', failedGoal, resumedGoal, requests: completedRequests - before });
      await screen('timeline-failure-resumes-goal');
      await timelinePanel().getByRole('button', { name: '关闭时间线', exact: true }).press('Enter');
    });
    await check('failed Timeline admission remains unknown and retries immediately with the same control', async () => {
      const sid = await createSession('时间线未接收立即重试验收');
      const tree = await page.evaluate(sid => { const tree = window.fixtureTimeline.createTimelineTree(sid, { title: 'WORKFLOW_ADMISSION_RETRY_TREE' }); window.fixtureTimeline.applyTimelinePatch(sid, { tree: tree.id, tasks: [{ id: 'retry-admission', title: '检查未接收请求', status: 'paused', note: '等待显式继续' }] }); return tree.id; }, sid);
      await openTimeline();
      const playback = timelinePanel().locator('.timeline-playback');
      const before = await requestCount();
      await page.evaluate(() => { window.fixtureWorkflowOriginalResolve = window.fixtureSettings.getState().resolveLLMConfig; window.fixtureSettings.setState({ resolveLLMConfig: async () => null }); });
      let control;
      try {
        await playback.click();
        await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return window.fixtureTimeline.getTimeline(chat.activeSessionId).view.annotations.at(-1)?.control?.delivery === 'unknown'; });
        control = (await timeline()).view.annotations.at(-1);
        assert.equal(control.control.outcome, null);
        assert.equal(await playback.getAttribute('data-retry'), 'true');
        assert.equal(await playback.isEnabled(), true, 'no model config never locks the request behind the confirmation timeout');
        await sameRequests(before, 'no config cannot claim provider admission');
        assert.equal((await state()).messages.length, 0, 'failed admission adds no user or assistant conversation messages');
        await page.evaluate(() => window.fixtureSettings.setState({ resolveLLMConfig: async () => { throw new Error('WORKFLOW_CONFIG_LOAD_FAILED'); } }));
        await playback.click();
        await timelinePanel().getByRole('alert').waitFor();
        await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });
        assert.equal((await timeline()).view.annotations.length, 1);
        assert.equal((await timeline()).view.annotations[0].id, control.id);
        assert.equal((await timeline()).view.annotations[0].control.delivery, 'unknown');
        assert.equal(await playback.isEnabled(), true, 'configuration read failures remain immediately retryable');
        await sameRequests(before, 'configuration errors never mark a nonexistent provider request accepted');
        await screen('timeline-admission-unknown-retry');
      } finally {
        await page.evaluate(() => { window.fixtureSettings.setState({ resolveLLMConfig: window.fixtureWorkflowOriginalResolve }); delete window.fixtureWorkflowOriginalResolve; });
      }
      await replies([{ calls: [
        { name: 'timeline_tasks', arguments: { tree, tasks: [{ id: 'retry-admission', status: 'active', note: 'WORKFLOW_ADMISSION_RETRY_APPLIED' }] } },
        { name: 'timeline_reply', arguments: { id: '$latest-timeline-discussion', text: 'WORKFLOW_ADMISSION_ACCEPTED' } },
      ] }, { text: 'WORKFLOW_ADMISSION_RETRY_FINISHED' }]);
      await playback.click();
      await page.waitForFunction(() => { const chat = window.fixtureChat.getState(); return window.fixtureTimeline.getTimeline(chat.activeSessionId).view.annotations.at(-1)?.reply?.text === 'WORKFLOW_ADMISSION_ACCEPTED'; });
      await idle();
      await page.getByRole('button', { name: '停止生成', exact: true }).waitFor({ state: 'hidden' });
      assert.equal((await timeline()).view.annotations.length, 1, 'successful admission still uses the original failed control identity');
      assert.equal((await timeline()).view.annotations[0].id, control.id);
      assert.equal((await timeline()).view.annotations[0].control.delivery, 'accepted');
      assert.equal((await timeline()).view.annotations[0].control.outcome.status, 'applied');
      await sameRequests(before + 2, 'the recovered model receives one task turn and one final answer');
      await screen('timeline-admission-retry-applied');
      await timelinePanel().getByRole('button', { name: '关闭时间线', exact: true }).press('Enter');
    });
    await check('history fixture retains pre/post workflow roots through page reloads', async () => {
      const history = await page.evaluate(async ownedSessions => {
        await window.fixtureFlushChat();
        const roots = await window.fixtureHistory.invoke('session_history_roots');
        return { complete: roots.complete, sessions: roots.sessions.filter(session => ownedSessions.includes(session.id)), commands: window.fixtureHistory.calls.map(call => call.command) };
      }, ownedSessions);
      assert.equal(history.complete, true); assert(history.sessions.length > 0);
      assert(history.sessions.some(session => session.messages.some(message => message.historyCheckpointId)), 'Sealed history roots retain linked workflow messages');
      assert(history.commands.includes('session_history_checkpoint')); assert(history.commands.includes('session_history_seal'));
    });
  } catch (error) {
    await screen('failure').catch(() => {});
    evidence.push({ name: 'failure', error: String(error.stack ?? error), body: await page.locator('body').innerText().catch(() => ''), aria: await page.locator('body').ariaSnapshot().catch(() => ''), dialogs: await page.locator('[role=dialog]').evaluateAll(nodes => nodes.map(node => ({ html: node.outerHTML, rect: node.getBoundingClientRect().toJSON() }))).catch(() => []), requests: await requestCount().catch(() => null), replies: await page.evaluate(() => window.fixtureWorkflowResponses).catch(() => []), permissionEvents: await page.evaluate(() => window.fixturePermissionEvents).catch(() => []), nativeWrites: await page.evaluate(() => window.fixtureWrites).catch(() => []), session: await state().catch(() => null) });
    throw error;
  } finally {
    await writeFile(path.join(screenshots, 'workflow-ui-evidence.json'), JSON.stringify({ evidence, ownedSessions }, null, 2));
    if (!page.isClosed()) {
      await page.getByRole('button', { name: '停止生成', exact: true }).click({ timeout: 1000 }).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
      await page.evaluate(async ({ originalSession, ownedSessions }) => {
        window.fixtureWorkflowReply = undefined;
        const chat = window.fixtureChat.getState();
        if (originalSession && !ownedSessions.includes(originalSession)) chat.setActiveSession(originalSession);
        for (const id of ownedSessions) chat.deleteSession(id);
        await window.fixtureFlushChat();
        sessionStorage.removeItem('workflow-ui-preserve-settings');
      }, { originalSession, ownedSessions }).catch(() => {});
      await page.close();
    }
  }
}
