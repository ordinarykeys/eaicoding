import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { resolveRetryPolicy } from '../runtime/llm-errors.mjs';

// Real settings/persistence logic with in-memory IDB and credential-free Tauri mocks.
const root = process.cwd();
await mkdir(path.join(root, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp/eaicoding-retry-settings-'));
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, removeItem() {} };
globalThis.retrySettingsIdb = new Map();
const originalFetch = globalThis.fetch;
globalThis.fetch = () => { throw new Error('Retry settings tests must not access the network'); };
const nativeCalls = [];
let signedIn = true;
let importCount = 0;
mockIPC((command, args) => {
  nativeCalls.push({ command, args: structuredClone(args) });
  if (command === 'deepseek_account_status') return { signedIn };
  if (command === 'sync_easy_language_env') return {};
  if (command === 'model_provider_save' || command === 'model_provider_remove') return null;
  assert.fail('Unexpected native operation: ' + command);
});

try {
  await build({
    stdin: {
      contents: "export { useSettingsStore } from './src/stores/settings';",
      resolveDir: root, loader: 'ts',
    },
    outfile: path.join(temp, 'settings.mjs'),
    bundle: true, platform: 'node', format: 'esm', target: 'node22',
    plugins: [{
      name: 'retry-settings-idb',
      setup(builder) {
        builder.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb', namespace: 'fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: 'import { createToolOutputIdbFixture } from ' + JSON.stringify(path.join(root, 'scripts/helpers/tool-output-idb-fixture.mjs')) + '; const fixture = createToolOutputIdbFixture(globalThis.retrySettingsIdb); export const { get, set, del } = fixture;',
          loader: 'js', resolveDir: root,
        }));
      },
    }],
  });
  const loadStore = async () => {
    const { useSettingsStore } = await import(pathToFileURL(path.join(temp, 'settings.mjs')).href + '?restart=' + ++importCount);
    if (!useSettingsStore.persist.hasHydrated()) {
      await new Promise(resolve => {
        const unsubscribe = useSettingsStore.persist.onFinishHydration(() => { unsubscribe(); resolve(); });
      });
    }
    return useSettingsStore;
  };
  const saved = () => JSON.parse(globalThis.retrySettingsIdb.get('eaicoding-settings'));
  const profile = (store, id) => store.getState().profiles.find(item => item.id === id);
  const providerInput = (name, retryPolicy) => ({
    name, provider: name, protocol: 'pi-ai', baseUrl: 'https://fixture.invalid/v1',
    model: name + '-a', models: [{ id: name + '-a', ownedBy: null }, { id: name + '-b', ownedBy: null }],
    maxTokens: 4096, temperature: 0.2, apiKey: '', envKey: 'FIXTURE_API_KEY', retryPolicy,
  });
  const expectDefault = config => {
    assert.equal(config.retryPolicy, undefined);
    const policy = resolveRetryPolicy(config.retryPolicy);
    assert.equal(policy.mode, 'normal');
    assert.equal(policy.maxRetries, 5);
    assert.equal(policy.initialDelayMs, 500);
    assert.equal(policy.maxDelayMs, 10000);
    assert.equal(policy.jitterRatio, 0.1);
  };

  const store = await loadStore();
  const officialId = store.getState().profiles[0].id;
  expectDefault(await store.getState().resolveLLMConfig());
  const defaultId = await store.getState().addProfile(providerInput('default-policy'));
  await store.getState().selectModel(defaultId, 'default-policy-a');
  expectDefault(await store.getState().resolveLLMConfig());
  assert(!Object.hasOwn(saved().state.profiles.find(item => item.id === defaultId), 'retryPolicy'));
  console.log('PASS omitted policies preserve legacy normal defaults for official and API providers');

  const normal = { mode: 'normal', maxRetries: 0, retryableCodes: ['SERVER', 'TIMEOUT'], backoff: { initialDelayMs: 15, maxDelayMs: 90, jitterRatio: 0 } };
  const expectedNormal = structuredClone(normal);
  const always = { mode: 'always', backoff: { initialDelayMs: 25, maxDelayMs: 150, jitterRatio: 0.2 } };
  const expectedAlways = structuredClone(always);
  const normalId = await store.getState().addProfile({ ...providerInput('normal-policy', normal), custom: true, protocol: 'openai-chat-completions' });
  const alwaysId = await store.getState().addProfile(providerInput('always-policy', always));
  normal.maxRetries = 99; normal.retryableCodes.push('AUTH'); normal.backoff.initialDelayMs = 75;
  always.backoff.maxDelayMs = 900;
  assert.deepEqual(profile(store, normalId).retryPolicy, expectedNormal);
  assert.deepEqual(profile(store, alwaysId).retryPolicy, expectedAlways);
  for (const [id, name, policy] of [[normalId, 'normal-policy', expectedNormal], [alwaysId, 'always-policy', expectedAlways]]) {
    for (const suffix of ['a', 'b']) {
      await store.getState().selectModel(id, name + '-' + suffix);
      const config = await store.getState().resolveLLMConfig();
      assert.equal(config.profileId, id);
      assert.equal(config.model, name + '-' + suffix);
      assert.deepEqual(config.retryPolicy, policy);
      assert(profile(store, id).models.every(model => !Object.hasOwn(model, 'retryPolicy')));
    }
  }
  await store.getState().selectModel(normalId, 'normal-policy-b');
  const detached = await store.getState().resolveLLMConfig();
  detached.retryPolicy.backoff.initialDelayMs = 40; detached.retryPolicy.retryableCodes.push('AUTH');
  assert.deepEqual(profile(store, normalId).retryPolicy, expectedNormal);
  assert.deepEqual((await store.getState().resolveLLMConfig()).retryPolicy, expectedNormal);
  console.log('PASS normal zero retries, provider/model switching and nested policy ownership stay isolated');

  const updated = { mode: 'normal', maxRetries: 3, retryableCodes: ['RATE_LIMIT'], backoff: { initialDelayMs: 30, maxDelayMs: 120 } };
  const expectedUpdated = structuredClone(updated);
  await store.getState().updateProfile(normalId, { retryPolicy: updated });
  updated.maxRetries = 10; updated.backoff.maxDelayMs = 1000; updated.retryableCodes.push('SERVER');
  assert.deepEqual(profile(store, normalId).retryPolicy, expectedUpdated);
  await store.getState().updateProfile(normalId, {
    envKey: 'UPDATED_FIXTURE_API_KEY', apiKey: '', baseUrl: 'https://changed.fixture.invalid/v1',
    protocol: 'pi-ai', models: profile(store, normalId).models, credentialConfigured: true,
  });
  assert.deepEqual(profile(store, normalId).retryPolicy, expectedUpdated);
  assert.deepEqual(profile(store, alwaysId).retryPolicy, expectedAlways);
  assert(!Object.hasOwn(nativeCalls.findLast(call => call.command === 'model_provider_save').args.input, 'retryPolicy'));
  const officialPolicy = { mode: 'always', backoff: { initialDelayMs: 10, maxDelayMs: 200 } };
  await store.getState().updateProfile(officialId, { retryPolicy: officialPolicy });
  await store.getState().selectModel(officialId, profile(store, officialId).model);
  const official = await store.getState().resolveLLMConfig();
  assert.equal(official.provider, 'deepseek');
  assert.equal(official.protocol, 'anthropic-messages');
  assert.deepEqual(official.retryPolicy, officialPolicy);
  signedIn = false;
  await assert.rejects(store.getState().resolveLLMConfig(), /登录 DeepSeek/);
  signedIn = true;
  console.log('PASS policy updates survive environment credential changes and official DeepSeek account routing');

  const invalidPolicies = [
    { mode: 'invalid' },
    { mode: 'normal', maxRetries: -1 },
    { mode: 'normal', retryableCodes: [] },
    { mode: 'always', backoff: { initialDelayMs: 100, maxDelayMs: 10 } },
  ];
  for (const invalid of invalidPolicies) {
    const before = structuredClone(store.getState().profiles), callsBefore = nativeCalls.length;
    const storageBefore = globalThis.retrySettingsIdb.get('eaicoding-settings');
    await assert.rejects(store.getState().addProfile(providerInput('invalid-policy', invalid)));
    await assert.rejects(store.getState().updateProfile(normalId, { retryPolicy: invalid, apiKey: 'fixture-not-a-secret' }));
    assert.deepEqual(store.getState().profiles, before);
    assert.equal(nativeCalls.length, callsBefore, 'validation precedes native credential writes');
    assert.equal(globalThis.retrySettingsIdb.get('eaicoding-settings'), storageBefore);
  }
  console.log('PASS invalid provider policies reject before changing profiles, storage or credentials');

  const restarted = await loadStore();
  assert.equal(restarted.getState().activeProfileId, officialId);
  assert.deepEqual((await restarted.getState().resolveLLMConfig()).retryPolicy, officialPolicy);
  for (const [id, policy] of [[normalId, expectedUpdated], [alwaysId, expectedAlways]]) {
    await restarted.getState().selectModel(id, profile(restarted, id).model);
    assert.deepEqual((await restarted.getState().resolveLLMConfig()).retryPolicy, policy);
  }
  const migrate = restarted.persist.getOptions().migrate;
  for (const version of [5, 9, 10]) {
    const source = saved().state;
    const migrated = migrate(source, version);
    for (const id of [officialId, normalId, alwaysId, defaultId]) {
      assert.deepEqual(migrated.profiles.find(item => item.id === id).retryPolicy, source.profiles.find(item => item.id === id).retryPolicy);
    }
  }
  const oldSettings = saved();
  oldSettings.version = 9;
  globalThis.retrySettingsIdb.set('eaicoding-settings', JSON.stringify(oldSettings));
  const upgraded = await loadStore();
  assert.deepEqual(profile(upgraded, officialId).retryPolicy, officialPolicy);
  assert.deepEqual(profile(upgraded, normalId).retryPolicy, expectedUpdated);
  assert.deepEqual((await upgraded.getState().resolveLLMConfig()).retryPolicy, expectedAlways);
  console.log('PASS restart hydration and legacy settings migration retain each provider policy');

  await upgraded.getState().updateProfile(normalId, { retryPolicy: undefined });
  await upgraded.getState().selectModel(normalId, profile(upgraded, normalId).model);
  expectDefault(await upgraded.getState().resolveLLMConfig());
  assert(!Object.hasOwn(saved().state.profiles.find(item => item.id === normalId), 'retryPolicy'));
  const cleared = await loadStore();
  expectDefault(await cleared.getState().resolveLLMConfig());
  assert.deepEqual(profile(cleared, alwaysId).retryPolicy, expectedAlways);
  console.log('PASS clearing an override returns to default without changing other providers after restart');

  const tampered = saved();
  tampered.state.profiles.find(item => item.id === normalId).retryPolicy = { mode: 'normal', maxRetries: -1 };
  globalThis.retrySettingsIdb.set('eaicoding-settings', JSON.stringify(tampered));
  const corrupted = await loadStore();
  const callsBeforeResolve = nativeCalls.length;
  await assert.rejects(corrupted.getState().resolveLLMConfig(), /最大重试次数/);
  assert.equal(nativeCalls.length, callsBeforeResolve);
  await corrupted.getState().updateProfile(normalId, { retryPolicy: undefined });
  expectDefault(await corrupted.getState().resolveLLMConfig());
  console.log('PASS resolved configs validate persisted policies and permit resetting an invalid override');
} finally {
  clearMocks();
  globalThis.fetch = originalFetch;
  delete globalThis.retrySettingsIdb;
  await rm(temp, { recursive: true, force: true });
}
