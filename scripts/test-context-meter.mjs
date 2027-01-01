import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function assertNoUnexpectedTooltips(page) {
  assert.equal(await page.locator('[title], [role="tooltip"]:not([data-context-tooltip]), .harness-composer-hint, .workbench-hint').count(), 0, 'only the requested context tooltip is allowed');
  assert(await page.locator('[role="tooltip"][data-context-tooltip]').count() <= 1, 'context tooltip cannot duplicate');
}

// Runs against the existing App/IndexedDB/Tauri browser fixture and production CSS.
export async function runContextMeterTests(page, screenshots) {
  const meter = page.locator('button.harness-context-meter');
  const tooltip = page.locator('[role="tooltip"][data-context-tooltip]');
  const panel = page.getByRole('dialog', { name: '上下文用量', exact: true });
  const input = page.getByRole('textbox', { name: '消息输入框', exact: true });
  const evidence = [];
  const viewport = page.viewportSize();
  const snapshot = await page.evaluate(() => {
    const chat = window.fixtureChat.getState();
    const settings = window.fixtureSettings.getState();
    return structuredClone({ activeSessionId: chat.activeSessionId, profiles: settings.profiles, activeProfileId: settings.activeProfileId, theme: settings.theme });
  });
  const fixture = await page.evaluate(() => {
    const chat = window.fixtureChat.getState();
    const sessionId = chat.createSession('上下文用量交互验收');
    const budget = { inputTokens: 123456, contextWindow: 1000000, outputReserve: 32000, compactions: 2, removedMessages: 8, summaryTokens: 4321, retainedTokens: 15000, truncatedToolMessages: 3, summaryCalls: 1, localCompactions: 1, compactedToolMessages: 3, locallySavedTokens: 6789, breakdown: { systemTokens: 12345, toolsTokens: 23456, messageTokens: 87655 } };
    const trace = { goal: 'context meter fixture', startedAt: 1, endedAt: 2, toolCallCount: 0, outcome: 'answer', finalAnswer: '上下文用量固定样本', steps: [], contextBudget: budget };
    const messageId = chat.appendMessage(sessionId, { role: 'assistant', content: trace.finalAnswer, agentTrace: trace });
    return { sessionId, messageId, budget };
  });
  const record = async name => {
    evidence.push({ name, label: await meter.getAttribute('aria-label'), tooltip: await tooltip.allTextContents(), panel: await panel.allTextContents() });
  };
  const setBudget = async budget => {
    await page.evaluate(({ sessionId, messageId, budget }) => {
      const chat = window.fixtureChat.getState();
      const message = chat.sessions.find(item => item.id === sessionId).messages.find(item => item.id === messageId);
      chat.updateMessage(sessionId, messageId, { agentTrace: { ...message.agentTrace, contextBudget: budget } });
    }, { ...fixture, budget });
  };
  const assertNoPopup = async label => {
    assert.equal(await tooltip.count(), 0, label + ': no stale context tooltip');
    assert.equal(await panel.count(), 0, label + ': no stale context panel');
  };
  const settle = async () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const geometry = async (target, label) => {
    const box = await target.boundingBox();
    const viewport = page.viewportSize();
    assert(box && box.width > 0 && box.height > 0, label + ' is painted');
    assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1, label + ' stays inside the viewport: ' + JSON.stringify(box));
    const measured = await target.evaluate(node => {
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const center = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      const canvas = document.createElement('canvas');
      const colors = canvas.getContext('2d');
      colors.fillStyle = style.backgroundColor;
      colors.fillRect(0, 0, 1, 1);
      const backgroundAlpha = colors.getImageData(0, 0, 1, 1).data[3] / 255;
      return { width: node.clientWidth, scrollWidth: node.scrollWidth, height: node.clientHeight, scrollHeight: node.scrollHeight, text: style.color, background: style.backgroundColor, backgroundAlpha, radius: style.borderTopLeftRadius, topmost: !!center && node.contains(center) };
    });
    assert(measured.scrollWidth <= measured.width + 1, label + ' has no horizontal content clipping');
    if (label.includes('panel')) {
      assert(measured.topmost, label + ' paints above the composer');
      assert.equal(measured.backgroundAlpha, 1, label + ' has an opaque background so composer text cannot bleed through');
      assert(Number.parseFloat(measured.radius) > 0, label + ' retains a valid corner radius without upstream theme variables');
    }
    return { box, ...measured };
  };
  const hoverHint = async () => {
    await input.focus();
    await page.mouse.move(2, 2);
    await assertNoPopup('before hover');
    await meter.hover();
    await tooltip.waitFor({ timeout: 2500 });
    return tooltip.textContent();
  };
  try {
    await page.waitForFunction(() => document.querySelector('button.harness-context-meter')?.getAttribute('aria-label')?.includes('123,456'));
    assert.equal(await meter.count(), 1, 'context meter is a single native button');
    assert.equal(await meter.getAttribute('type'), 'button');
    assert.equal(await meter.getAttribute('aria-haspopup'), 'dialog');
    assert.equal(await meter.getAttribute('aria-expanded'), 'false');
    assert.equal(await meter.getAttribute('title'), null, 'do not reintroduce native title tooltips');
    assert.match(await meter.getAttribute('aria-label'), /上下文已用\s*12%.*123,456\s*\/\s*1,000,000\s*tokens/);
    assert.match(await meter.textContent(), /12%/, 'percent is visible alongside the ring');
    const ring = await meter.locator('svg').boundingBox();
    assert(ring && ring.width === 14 && ring.height === 14, 'DSH ring retains its 14px footprint');

    await input.focus();
    await page.mouse.move(2, 2);
    await meter.hover();
    await page.waitForTimeout(80);
    await page.mouse.move(2, 2);
    await page.waitForTimeout(250);
    await assertNoPopup('leaving before the hover deadline');
    await page.evaluate(() => {
      const button = document.querySelector('button.harness-context-meter');
      window.fixtureContextHover = { started: 0, appeared: null };
      button.addEventListener('pointerenter', () => { window.fixtureContextHover.started = performance.now(); }, { once: true });
      window.fixtureContextObserver = new MutationObserver(() => {
        if (document.querySelector('[role="tooltip"][data-context-tooltip]') && window.fixtureContextHover.appeared === null) window.fixtureContextHover.appeared = performance.now();
      });
      window.fixtureContextObserver.observe(document.body, { childList: true, subtree: true });
    });
    await meter.hover();
    assert.equal(await tooltip.count(), 0, 'hover hint waits instead of opening synchronously');
    await tooltip.waitFor({ timeout: 2500 });
    const timing = await page.evaluate(() => { window.fixtureContextObserver.disconnect(); return window.fixtureContextHover; });
    const delay = timing.appeared - timing.started;
    assert(delay >= 180 && delay < 1500, 'context hover uses a 200ms delay: ' + delay);
    const hint = await tooltip.textContent();
    assert.match(hint, /12%/);
    assert.match(hint, /123,456\s*\/\s*1,000,000\s*tokens/i, 'hover exposes exact token values');
    const describedBy = await meter.getAttribute('aria-describedby');
    assert(describedBy && describedBy.split(/\s+/).includes(await tooltip.getAttribute('id')), 'accessible hint is linked to its trigger');
    await assertNoUnexpectedTooltips(page);
    await page.screenshot({ path: path.join(screenshots, 'context-meter-hover-light.png'), animations: 'disabled' });
    evidence.push({ name: '200ms-hover', delayMs: delay, hint });
    await page.mouse.move(2, 2);
    await tooltip.waitFor({ state: 'detached' });

    await meter.focus();
    await tooltip.waitFor({ timeout: 2500 });
    assert.match(await tooltip.textContent(), /12%/);
    await record('keyboard-focus-tooltip');
    await input.focus();
    await tooltip.waitFor({ state: 'detached' });

    for (const activation of ['click', 'Enter', 'Space']) {
      if (activation === 'click') await meter.click();
      else { await meter.focus(); await meter.press(activation); }
      await panel.waitFor();
      assert.equal(await meter.getAttribute('aria-expanded'), 'true', activation + ' opens the panel');
      assert.equal(await tooltip.count(), 0, 'tooltip and panel are mutually exclusive');
      const text = await panel.textContent();
      assert.match(text, /12%/);
      assert.match(text, /123,456/);
      assert.match(text, /1,000,000/);
      for (const [label, value] of [['系统提示', '~12,345'], ['工具定义', '~23,456'], ['对话消息', '~87,655'], ['已用 Token', '123,456'], ['上下文窗口', '1,000,000'], ['剩余容量', '876,544'], ['上次请求输出预留', '32,000'], ['本轮自动压缩', '2 次']]) {
        const row = panel.locator('.harness-context-row').filter({ has: page.getByText(label, { exact: true }) });
        assert.equal((await row.locator('dd').textContent()).trim(), value, 'panel exposes real ' + label + ' count');
      }
      await record(activation + '-panel');
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'detached' });
      assert.equal(await meter.getAttribute('aria-expanded'), 'false');
      await settle();
      await assertNoPopup('Escape after ' + activation);
    }
    await meter.click(); await panel.waitFor();
    await meter.click(); await panel.waitFor({ state: 'detached' });
    await assertNoPopup('second click');
    await meter.click(); await panel.waitFor();
    await input.click(); await panel.waitFor({ state: 'detached' });
    await assertNoPopup('outside click');

    await meter.click(); await panel.waitFor();
    const emptySession = await page.evaluate(() => window.fixtureChat.getState().createSession('上下文空数据验收'));
    await page.waitForFunction(() => document.querySelector('button.harness-context-meter')?.getAttribute('aria-label') === '暂无上下文用量数据');
    await assertNoPopup('session switch');
    assert.doesNotMatch(await meter.textContent(), /0%/, 'an empty session cannot masquerade as measured zero usage');
    const emptyHint = await hoverHint();
    assert.match(emptyHint, /暂无上下文用量数据/);
    assert.doesNotMatch(emptyHint, /0\s*\//);
    await meter.click(); await panel.waitFor();
    assert.match(await panel.textContent(), /暂无上下文用量数据/);
    assert.doesNotMatch(await panel.textContent(), /(?:NaN|Infinity|123,456|12,345)/);
    await record('unknown-empty-session');
    await page.evaluate(({ sessionId, emptySession }) => { window.fixtureChat.getState().setActiveSession(sessionId); window.fixtureChat.getState().deleteSession(emptySession); }, { ...fixture, emptySession });
    await page.waitForFunction(() => document.querySelector('button.harness-context-meter')?.getAttribute('aria-label')?.includes('123,456'));
    await assertNoPopup('return to measured session');
    await hoverHint();
    await page.evaluate(() => window.fixtureChat.getState().createSession('上下文空数据验收'));
    await settle();
    await page.waitForTimeout(250);
    await assertNoPopup('session switch from tooltip');
    await page.evaluate(({ sessionId }) => window.fixtureChat.getState().setActiveSession(sessionId), fixture);
    await settle();

    for (const popup of ['panel', 'tooltip']) {
      if (popup === 'panel') { await meter.click(); await panel.waitFor(); }
      else await hoverHint();
      await page.evaluate(async () => {
        const settings = window.fixtureSettings.getState();
        const profile = settings.profiles.find(item => item.id === settings.activeProfileId);
        await settings.selectModel(profile.id, profile.model === 'deepseek-flash' ? 'deepseek-v4-pro' : 'deepseek-flash');
      });
      await settle();
      await page.waitForTimeout(250);
      await assertNoPopup('model switch from ' + popup);
      await input.focus(); await page.mouse.move(2, 2);
    }

    for (const [tokens, pressure] of [[800000, 'high'], [950000, 'critical']]) {
      await setBudget({ ...fixture.budget, inputTokens: tokens });
      await page.waitForFunction(({ pressure }) => document.querySelector('button.harness-context-meter')?.getAttribute('data-pressure') === pressure, { pressure });
      assert.equal(await meter.getAttribute('data-pressure'), pressure);
    }
    await setBudget({ ...fixture.budget, inputTokens: 1234567 });
    await page.waitForFunction(() => document.querySelector('button.harness-context-meter')?.getAttribute('aria-label')?.includes('1,234,567'));
    assert.match(await meter.getAttribute('aria-label'), /100%.*1,234,567/);
    assert.equal(await meter.getAttribute('data-pressure'), 'critical');
    assert.match(await hoverHint(), /1,234,567/);
    await meter.click(); await panel.waitFor();
    assert.match(await panel.textContent(), /100%/);
    assert.match(await panel.textContent(), /1,234,567/);
    assert.match(await panel.textContent(), /已超出当前窗口\s*234,567\s*Token/, 'overflow remains visible even when the display ring and percent cap at 100%');
    assert.doesNotMatch(await panel.textContent(), /NaN|Infinity/);
    await record('overflow-preserves-real-total');
    const arc = await meter.locator('circle').last().getAttribute('stroke-dasharray');
    if (arc) { const segments = arc.split(/[ ,]+/).map(Number); assert(segments.every(Number.isFinite) && segments[0] <= segments[1] + 0.01, 'only the painted ring is clamped at a full circle'); }
    await page.screenshot({ path: path.join(screenshots, 'context-meter-overflow.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');

    const legacyBudget = { ...fixture.budget }; delete legacyBudget.breakdown;
    await setBudget(legacyBudget);
    await meter.click(); await panel.waitFor();
    const legacy = await panel.textContent();
    assert.match(legacy, /123,456/);
    assert.match(legacy, /(?:暂无|不可用|未记录|无法).*?(?:构成|组成)|(?:构成|组成).*?(?:暂无|不可用|未记录|无法)/, 'old traces explicitly mark missing composition');
    const legacyValues = (await panel.locator('dd').allTextContents()).map(value => value.trim());
    assert(['~12,345', '~23,456', '~87,655'].every(value => !legacyValues.includes(value)), 'do not invent or retain stale component values');
    await record('legacy-missing-breakdown');
    await page.keyboard.press('Escape');
    await setBudget({ ...fixture.budget, inputTokens: 0, breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 } });
    await page.waitForFunction(() => /^上下文已用\s*0%/.test(document.querySelector('button.harness-context-meter')?.getAttribute('aria-label') ?? ''));
    assert.match(await hoverHint(), /0\s*\/\s*1,000,000/);
    await input.focus(); await page.mouse.move(2, 2);
    await setBudget(fixture.budget);

    for (const theme of ['light', 'dark']) {
      await page.evaluate(theme => window.fixtureSettings.getState().setTheme(theme), theme);
      for (const width of [1366, 960, 640]) {
        await page.setViewportSize({ width, height: 600 });
        await hoverHint();
        const hintGeometry = await geometry(tooltip, 'context tooltip ' + theme + '/' + width);
        await meter.click(); await panel.waitFor();
        await settle();
        assert.equal(await tooltip.count(), 0);
        const panelGeometry = await geometry(panel, 'context panel ' + theme + '/' + width);
        const anchor = await meter.boundingBox();
        assert(panelGeometry.box.y + panelGeometry.box.height <= anchor.y + 1 || panelGeometry.box.y >= anchor.y + anchor.height - 1, 'context panel does not cover its trigger');
        await assertNoUnexpectedTooltips(page);
        evidence.push({ name: 'geometry', theme, width, hint: hintGeometry, panel: panelGeometry });
        await page.screenshot({ path: path.join(screenshots, 'context-meter-' + theme + '-' + width + '.png'), animations: 'disabled' });
        await page.keyboard.press('Escape');
        await input.focus(); await page.mouse.move(2, 2);
      }
    }
    console.log('PASS context meter: 200ms hover, exact tokens/percent, focus, click/Enter/Space, mutual exclusion, dismissal, session/model cleanup, unknown/zero/overflow/legacy data, real composition/compaction and light/dark narrow geometry');
  } catch (error) {
    await page.screenshot({ path: path.join(screenshots, 'context-meter-failure.png'), animations: 'disabled' }).catch(() => {});
    evidence.push({ name: 'failure', error: String(error.stack ?? error), label: await meter.getAttribute('aria-label').catch(() => null), tooltip: await tooltip.allTextContents().catch(() => []), panel: await panel.allTextContents().catch(() => []) });
    throw error;
  } finally {
    await page.evaluate(() => window.fixtureContextObserver?.disconnect()).catch(() => {});
    await writeFile(path.join(screenshots, 'context-meter-evidence.json'), JSON.stringify({ fixture, evidence }, null, 2));
    await page.keyboard.press('Escape').catch(() => {});
    await page.evaluate(({ snapshot, sessionId }) => {
      const chat = window.fixtureChat.getState();
      if (snapshot.activeSessionId) chat.setActiveSession(snapshot.activeSessionId);
      chat.deleteSession(sessionId);
      for (const session of window.fixtureChat.getState().sessions) if (session.title === '上下文空数据验收') chat.deleteSession(session.id);
      window.fixtureSettings.setState({ profiles: snapshot.profiles, activeProfileId: snapshot.activeProfileId });
      window.fixtureSettings.getState().setTheme(snapshot.theme);
    }, { snapshot, sessionId: fixture.sessionId });
    await page.setViewportSize(viewport);
    await input.focus();
    await page.mouse.move(2, 2);
  }
}
