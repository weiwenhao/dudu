import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { codebuddyRuntime, kimiRuntime } from '@dudu/oar-adapter';
import { createModelCache } from '../host/providers/model-cache.mjs';
import { createOarProvider } from '../host/providers/oar.mjs';

// DSH's model catalog (and with it the phone's catalog.get) waits for every harness at once. A harness that cannot reach its
// servers takes ~24 s to give up (owner, 2026-11-24: Antigravity without a proxy), so the plugin must never make a menu wait for
// one: the list that was read is served at once, and asking for it never starts the harness (owner, 2026-11-27: with Claude selected,
// a menu must not wake Codex or Antigravity, and a reading of Antigravity's models left an empty conversation behind every time).

const FALLBACK = [{ id: 'default', displayName: 'Default' }];
const OLD = [{ id: 'opus', displayName: 'Opus' }];
const NEW = [{ id: 'opus', displayName: 'Opus' }, { id: 'sonnet', displayName: 'Sonnet' }];
const HOURS = 60 * 60_000;
const DAYS = 24 * HOURS;

/** A harness whose n-th model listing is what `answers[n]()` returns (a promise the test settles). `calls` says where each reading ran. */
function harness(answers: Array<() => Promise<any>>, modelsChanged?: () => void, extra: Record<string, unknown> = {}, create: Record<string, unknown> = {}) {
  let asked = 0;
  const calls: any[] = [];
  const runtime = { listModels: (_installation: any, options: any) => { calls.push(options); return answers[asked++](); } };
  const provider = createOarProvider({
    id: 'fake', name: 'Fake', runtime, binaryEnv: 'FAKE_BIN', tools: [], login: 'Sign in.', normalizer: () => ({}),
    fallbackModels: FALLBACK, scrub: { patterns: [] }, session: () => ({}), ...extra,
  } as any);
  const driver = provider.create({ installation: { kind: 'available', via: 'executable', command: '/bin/fake' }, modelsChanged, ...create } as any);
  return { driver, asked: () => asked, calls };
}
const ids = async (driver: any) => (await driver.listModels()).map((model: any) => model.id);
const settle = () => new Promise((resolve) => setImmediate(resolve));
const ok = (models: any[]) => ({ kind: 'ok', models });
const fail = () => Promise.reject(new Error('offline'));
/** A session starts on the harness (the runtime has no session to give: only what comes before it matters). */
const startSession = (driver: any) => driver.start({ prompt: 'hi', cwd: tmpdir(), permission: 'danger-full-access', signal: new AbortController().signal }).catch(() => {});

async function acpListing(t: TestContext, canDelete = false) {
  const cwd = await mkdtemp(join(tmpdir(), 'dudu-acp-listing-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const fixture = new URL('./fixtures/oar-listing-acp.cjs', import.meta.url);
  const command = join(cwd, process.platform === 'win32' ? 'listing.cmd' : 'listing');
  if (process.platform === 'win32') {
    await copyFile(fixture, join(cwd, 'agent.cjs'));
    await writeFile(command, '@"%DUDU_TEST_NODE%" "%~dp0agent.cjs" %*\r\n');
  } else {
    await writeFile(command, `#!/usr/bin/env node\n${await readFile(fixture, 'utf8')}`, { mode: 0o700 });
  }
  const env = {
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
    DUDU_TEST_NODE: process.execPath,
    DUDU_TEST_SESSION_DELETE: canDelete ? '1' : '0',
  };
  return {
    installation: { kind: 'available', via: 'executable', command } as const,
    options: { cwd, env },
    requests: async () => (await readFile(join(cwd, 'requests.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
    args: async () => JSON.parse(await readFile(join(cwd, 'args.json'), 'utf8')) as string[],
  };
}

test('Kimi deletes the session opened to list models', async t => {
  const probe = await acpListing(t, true);
  assert.deepEqual(await kimiRuntime.listModels(probe.installation, probe.options), ok([
    { id: 'test-model', displayName: 'Test Model', default: true },
  ]));
  assert.deepEqual(await probe.requests(), [
    { method: 'initialize' },
    { method: 'session/new' },
    { method: 'session/delete', sessionId: 'model-probe' },
  ]);
});

test('Kimi skips model probes when the CLI cannot delete sessions', async t => {
  const probe = await acpListing(t);
  const result = await kimiRuntime.listModels(probe.installation, probe.options);
  assert.equal(result.kind, 'unsupported');
  assert.deepEqual(await probe.requests(), [{ method: 'initialize' }]);
});

test('CodeBuddy disables session persistence when listing models', async t => {
  const probe = await acpListing(t);
  assert.deepEqual(await codebuddyRuntime.listModels(probe.installation, probe.options), ok([
    { id: 'test-model', displayName: 'Test Model', default: true },
  ]));
  assert.ok((await probe.args()).includes('--no-session-persistence'));
});

test('a harness that cannot say does not hold the menu, and its late answer is there for the next ask', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const first = Promise.withResolvers<any>();
  const { driver, asked } = harness([() => first.promise]);
  const waiting = ids(driver);
  t.mock.timers.tick(3_000);
  assert.deepEqual(await waiting, ['default'], 'after the first ask has waited a little, the list the plugin knows');
  assert.deepEqual(await ids(driver), ['default'], 'and an ask in the meantime does not wait again');
  first.resolve(ok(NEW));
  await settle();
  assert.deepEqual(await ids(driver), ['opus', 'sonnet'], 'what the harness said when it was done');
  assert.equal(asked(), 1);
});

test('a list that was read is served as it is, however old: asking for it never starts a reading', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const second = Promise.withResolvers<any>();
  const { driver, asked } = harness([() => Promise.resolve(ok(OLD)), () => second.promise]);
  assert.deepEqual(await ids(driver), ['opus']);
  t.mock.timers.tick(30 * DAYS);
  for (let i = 0; i < 5; i++) assert.deepEqual(await ids(driver), ['opus']);
  await settle();
  assert.equal(asked(), 1, 'asked for a month: the harness was started once');
  // Made stale on purpose (Settings > Providers, a changed setting): the next ask serves the old list at once and one reading starts, however many ask.
  driver.refreshModels();
  const [a, b] = await Promise.all([ids(driver), ids(driver)]);
  assert.deepEqual([a, b], [['opus'], ['opus']], 'the old list, without waiting for the reading');
  assert.equal(asked(), 2, 'two asks at the same time start one reading');
  second.resolve(ok(NEW));
  await settle();
  assert.deepEqual(await ids(driver), ['opus', 'sonnet']);
  assert.equal(asked(), 2, 'and the next ask starts nothing');
});

test('a session that starts on the harness reads nothing either: what was read is kept for good', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { driver, asked } = harness([() => Promise.resolve(ok(OLD)), () => Promise.resolve(ok(NEW))]);
  assert.deepEqual(await ids(driver), ['opus']);
  t.mock.timers.tick(30 * DAYS);
  await startSession(driver);
  await settle();
  assert.equal(asked(), 1, 'a month later, a session starts on it: the harness is not asked');
  assert.deepEqual(await ids(driver), ['opus']);
});

test('a harness that fails to read again keeps what it said before, and is read again when someone asks again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { driver, asked } = harness([() => Promise.resolve(ok(OLD)), fail, () => Promise.resolve(ok(NEW))]);
  await ids(driver);
  driver.refreshModels();
  assert.deepEqual(await ids(driver), ['opus'], 'the old list while the failing reading runs');
  await settle();
  assert.equal(asked(), 2);
  t.mock.timers.tick(HOURS);
  assert.deepEqual(await ids(driver), ['opus']);
  await startSession(driver);
  await settle();
  assert.equal(asked(), 2, 'neither asking nor a session that starts tries again');
  driver.refreshModels();
  await ids(driver);
  await settle();
  assert.equal(asked(), 3, 'a person asking again does');
  assert.deepEqual(await ids(driver), ['opus', 'sonnet']);
});

test('settings saved while a reading is under way drop what it says', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-model-list-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'models.json');
  const cache = createModelCache(file);
  const writes: Promise<void>[] = [];
  const modelCache = {
    get: cache.get,
    set: (...args: Parameters<typeof cache.set>) => {
      const write = cache.set(...args);
      writes.push(write);
      return write;
    },
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const old = Promise.withResolvers<any>();
  const fresh = Promise.withResolvers<any>();
  const { driver, asked } = harness([() => Promise.resolve(ok(OLD)), () => old.promise, () => fresh.promise], undefined, {}, { modelCache });
  await ids(driver);
  driver.refreshModels();
  await ids(driver);
  driver.refreshModels();
  assert.deepEqual(await ids(driver), ['opus']);
  assert.equal(asked(), 3, 'read anew with the new settings');
  fresh.resolve(ok(NEW));
  await settle();
  assert.deepEqual(await ids(driver), ['opus', 'sonnet']);
  old.resolve(ok([{ id: 'stale', displayName: 'Stale' }]));
  await settle();
  assert.deepEqual(await ids(driver), ['opus', 'sonnet'], 'what the old settings gave is not used');
  await Promise.all(writes);
  const restarted = harness([], undefined, {}, { modelCache: createModelCache(file) });
  assert.deepEqual(await ids(restarted.driver), ['opus', 'sonnet'], 'what the old settings gave was not written');
  assert.equal(restarted.asked(), 0);
});

// DSH's client keeps the first catalog it gets until it hears `llm/models-updated`: without the announcement a menu that was given the
// stand-in stays on "Default" for good (owner, 2026-11-24: Antigravity, whose listing now takes 11 s).
test('a list that replaces one DSH was given is announced, and only then', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const slow = Promise.withResolvers<any>();
  const told: string[] = [];
  const { driver } = harness([() => slow.promise, () => Promise.resolve(ok(NEW)), () => Promise.resolve(ok(NEW))], () => told.push('changed'));
  const waiting = ids(driver);
  t.mock.timers.tick(3_000);
  assert.deepEqual(await waiting, ['default'], 'the stand-in is what DSH was given');
  slow.resolve(ok(OLD));
  await settle();
  assert.deepEqual(told, ['changed'], 'the reading that ends after the stand-in went out is announced');
  assert.deepEqual(await ids(driver), ['opus'], 'and DSH, asking again, gets it');
  driver.refreshModels();
  await ids(driver);
  await settle();
  assert.deepEqual(told, ['changed', 'changed'], 'a model found by a later reading is announced');
  driver.refreshModels();
  await ids(driver);
  await settle();
  assert.deepEqual(told, ['changed', 'changed'], 'a reading that finds the same list is not');
});

test('a list that is read before anything was handed out is not announced', async () => {
  const told: string[] = [];
  const { driver } = harness([() => Promise.resolve(ok(OLD))], () => told.push('changed'));
  assert.deepEqual(await ids(driver), ['opus']);
  await settle();
  assert.deepEqual(told, []);
});

// 2026-11-27: a harness that has said nothing yet is the one asked again, and it was asked every minute.
/** Ask until the n-th reading, after each failure checking that nothing is read a moment before its wait is over and something is a moment after. */
async function waits(t: any, driver: any, asked: () => number, minutes: number[]) {
  await ids(driver);
  await settle();
  let reads = 1;
  for (const wait of minutes) {
    t.mock.timers.tick(wait * 60_000 - 1);
    await ids(driver);
    await settle();
    assert.equal(asked(), reads, `not asked before ${wait} minutes are over`);
    t.mock.timers.tick(2);
    await ids(driver);
    await settle();
    assert.equal(asked(), ++reads, `asked once ${wait} minutes are over`);
  }
}

test('a harness that has said nothing yet is asked after a minute, two, four... at most an hour', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { driver, asked } = harness(Array.from({ length: 10 }, () => fail));
  await waits(t, driver, asked, [1, 2, 4, 8, 16, 32, 60, 60]);
  assert.deepEqual(await ids(driver), ['default'], 'what the plugin knows until the harness says');
});

test('a harness that asks for it is read in a folder of its own, which is cleared after every reading', async () => {
  const cleared: any[] = [];
  const second = Promise.withResolvers<void>();
  const failing = harness([fail, () => Promise.resolve(ok(OLD))], undefined,
    { listingInFolder: true, listingCleanup: async (options: any) => { cleared.push(options); if (cleared.length === 2) second.resolve(); throw new Error('a cleanup that fails does not fail the reading'); } },
    { listingFolder: tmpdir() });
  assert.deepEqual(await ids(failing.driver), ['default']);
  assert.deepEqual(failing.calls.map((options) => options.cwd), [tmpdir()], 'the reading ran in that folder');
  assert.deepEqual(cleared.map((options) => options.folder), [tmpdir()], 'and what it left was cleared, although the reading failed');
  assert.equal(typeof cleared[0].since, 'number', 'with the time the reading began, so that only what it made is looked at');
  failing.driver.refreshModels();
  await ids(failing.driver);
  await second.promise;
  await settle();
  assert.deepEqual(await ids(failing.driver), ['opus']);
  // One that does not ask for it keeps the home folder and has nothing cleared.
  const other = harness([() => Promise.resolve(ok(OLD))], undefined, { listingCleanup: async () => { throw new Error('never called'); } }, { listingFolder: tmpdir() });
  assert.deepEqual(await ids(other.driver), ['opus']);
  assert.notEqual(other.calls[0].cwd, tmpdir());
});

// 2026-11-27: `agy models` lists the account's models without a conversation, and OAR's reading of them (an ACP session) makes one. What agy said of its models is kept, with the mark that `agy models` gave
// then and the harness's version: the models are read in full only when the mark or the version is not what it was.
test('a harness whose models can be checked cheaply is read in full only when what the check says has changed', async () => {
  const kept = new Map<string, any>();
  const modelCache = { get: async (id: string) => kept.get(id), set: async (id: string, entry: any) => { kept.set(id, entry); } };
  let mark: string | null = 'one';
  const cleared: string[] = [];
  const extra = { modelsMark: async () => mark, listingInFolder: true, listingCleanup: async () => { cleared.push('cleared'); } };
  // A reading in full makes its folder first (real I/O), so the test waits for the harness to be asked and not for a time.
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const answer = (n: number, models: any[]) => () => { started[n].resolve(); return Promise.resolve(ok(models)); };
  const { driver, asked } = harness([answer(0, OLD), answer(1, NEW), answer(2, NEW)], undefined, extra, { modelCache, listingFolder: tmpdir() });
  assert.deepEqual(await ids(driver), ['opus']);
  await started[0].promise;
  await settle();
  assert.equal(asked(), 1, 'nothing was kept: read in full');
  assert.equal(kept.get('fake').mark, 'one');
  driver.refreshModels();
  await ids(driver);
  await settle();
  assert.equal(asked(), 1, 'the mark is what it was: no session');
  assert.equal(cleared.length, 1, 'and nothing to clear');
  assert.deepEqual(await ids(driver), ['opus']);
  mark = 'two';
  driver.refreshModels();
  await ids(driver);
  await started[1].promise;
  await settle();
  assert.equal(asked(), 2, 'the mark changed: read in full');
  assert.deepEqual(await ids(driver), ['opus', 'sonnet']);
  assert.equal(kept.get('fake').mark, 'two');
  mark = null;
  driver.refreshModels();
  await ids(driver);
  await started[2].promise;
  await settle();
  assert.equal(asked(), 3, 'the harness cannot say: read in full');
  assert.equal(kept.get('fake').mark, '', 'and kept without a mark, which no later mark will equal: the next check reads in full too');
});

test('a new version of the harness is read in full, the same version is not', async () => {
  const kept = new Map<string, any>();
  const modelCache = { get: async (id: string) => kept.get(id), set: async (id: string, entry: any) => { kept.set(id, entry); } };
  const extra = { modelsMark: async () => 'same' };
  const installation = (version: string) => ({ kind: 'available', via: 'executable', command: '/bin/fake', version });
  const first = harness([() => Promise.resolve(ok(OLD))], undefined, extra, { modelCache, installation: installation('1.5.18') });
  assert.deepEqual(await ids(first.driver), ['opus']);
  await settle();
  const restarted = harness([], undefined, extra, { modelCache, installation: installation('1.5.18') });
  assert.deepEqual(await ids(restarted.driver), ['opus'], 'a restart finds what was kept');
  assert.equal(restarted.asked(), 0);
  const updated = harness([() => Promise.resolve(ok(NEW))], undefined, extra, { modelCache, installation: installation('1.5.19') });
  assert.deepEqual(await ids(updated.driver), ['opus', 'sonnet']);
  assert.equal(updated.asked(), 1);
});

// 2026-11-27 (owner): the models are kept for good, and read anew only when a person asks, the harness was updated, or there is nothing yet.
test('what was read is found again after a restart, and the harness is not asked', async () => {
  const kept = new Map<string, any>();
  const modelCache = { get: async (id: string) => kept.get(id), set: async (id: string, entry: any) => { kept.set(id, entry); } };
  const installation = (version: string, command = '/bin/fake') => ({ kind: 'available', via: 'executable', command, version });
  const first = harness([() => Promise.resolve(ok(OLD))], undefined, {}, { modelCache, installation: installation('2.1.0') });
  assert.deepEqual(await ids(first.driver), ['opus']);
  await settle();
  assert.deepEqual([kept.get('fake').version, kept.get('fake').command, kept.get('fake').mark], ['2.1.0', '/bin/fake', ''], 'kept with what it was read for');
  const restarted = harness([], undefined, {}, { modelCache, installation: installation('2.1.0') });
  restarted.driver.warmModels();
  assert.deepEqual(await ids(restarted.driver), ['opus'], 'at once, with no waiting for the harness');
  await settle();
  assert.equal(restarted.asked(), 0, 'and nothing was started for it');
  restarted.driver.refreshModels();
  await ids(restarted.driver).catch(() => {});
});

test('a harness that was updated or moved is read again, and one that someone asked to read again is too', async () => {
  const kept = new Map<string, any>();
  const modelCache = { get: async (id: string) => kept.get(id), set: async (id: string, entry: any) => { kept.set(id, entry); } };
  kept.set('fake', { mark: '', version: '2.1.0', command: '/bin/fake', models: OLD });
  const installation = (version: string, command = '/bin/fake') => ({ kind: 'available', via: 'executable', command, version });
  const updated = harness([() => Promise.resolve(ok(NEW))], undefined, {}, { modelCache, installation: installation('2.2.0') });
  assert.deepEqual(await ids(updated.driver), ['opus', 'sonnet'], 'another version');
  const moved = harness([() => Promise.resolve(ok(NEW))], undefined, {}, { modelCache, installation: installation('2.1.0', '/opt/fake') });
  assert.deepEqual(await ids(moved.driver), ['opus', 'sonnet'], 'another path');
  kept.set('fake', { mark: '', version: '2.1.0', command: '/bin/fake', models: OLD });
  const asked = harness([() => Promise.resolve(ok(NEW))], undefined, {}, { modelCache, installation: installation('2.1.0') });
  assert.deepEqual(await ids(asked.driver), ['opus']);
  asked.driver.refreshModels();
  await ids(asked.driver);
  await settle();
  assert.equal(asked.asked(), 1, 'asked to read again: read, whatever is kept');
  assert.deepEqual(await ids(asked.driver), ['opus', 'sonnet']);
});
