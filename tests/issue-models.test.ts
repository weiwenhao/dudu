import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueModels } from '../host/assistant/issues/models.mjs';
import { createAgentSessions } from '../host/assistant/home/agent-sessions.mjs';
import { createAssignment } from '../host/assistant/home/assign.mjs';
import { createIssues } from '../host/assistant/issues/index.mjs';
import { createIssuesApi } from '../host/assistant/issues/api.mjs';
import { createWithAttachments } from '../host/assistant/issues/create-with-attachments.mjs';
import { createNativeBoard } from '../host/native-board.mjs';
import { fakeDsh } from './fake-dsh.mjs';
import { codexConfiguration } from '../packages/oar-adapter/desktop-installation.mjs';

const project = { name: 'docs', path: '/work/docs' };
const reasoning = { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' };
const catalog = {
  default: { provider: 'deepseek-official', model: 'same', reasoningEffort: 'low' },
  groups: [
    { id: 'codex', models: [{ id: 'cached', name: 'Cached', reasoning }, { id: 'configured', name: 'Configured', reasoning }] },
    { id: 'deepseek-official', models: [{ id: 'same', name: 'Official', reasoning }] },
    { id: 'custom', models: [{ id: 'same', name: 'Custom', reasoning }] },
  ],
};

test('Codex defaults read native configuration for the project and always close the probe without creating a thread', async () => {
  const requests: any[] = [];
  let closed = 0;
  const client = {
    spawned: Promise.resolve(), exited: Promise.resolve(0),
    handle() {}, notify() {}, kill() { closed++; },
    async request(method: string, params: any) {
      requests.push([method, params]);
      return method === 'config/read' ? { config: { model: 'configured', model_reasoning_effort: 'high', privateValue: 'not returned' } } : {};
    },
  };
  const result = await codexConfiguration({ command: 'codex' }, { cwd: project.path }, () => client);
  assert.deepEqual(result, { model: 'configured', effort: 'high' });
  assert.deepEqual(requests.map(([method]) => method), ['initialize', 'config/read']);
  assert.deepEqual(requests[1][1], { cwd: project.path, includeLayers: false });
  assert.equal(closed, 1);
  client.request = async () => { throw new Error('probe failed'); };
  await assert.rejects(codexConfiguration({ command: 'codex' }, { cwd: project.path }, () => client), /probe failed/);
  assert.equal(closed, 2);
});

test('creation defaults read the selected provider configuration even when the cached first model differs', async () => {
  const requested: any[] = [];
  const options = await issueModels({
    models: async () => catalog,
    defaults: async (agent: string, options: any) => {
      requested.push([agent, options]);
      return { model: 'configured', effort: 'high' };
    },
  }, { agent: 'codex', project });
  assert.deepEqual(requested, [['codex', { cwd: project.path }]]);
  assert.deepEqual(options.selection, { provider: 'codex', model: 'configured', reasoningEffort: 'high' });
  assert.deepEqual(options.models.map((model: any) => model.name), ['Cached', 'Configured']);
  assert.deepEqual(options.models[1].efforts, reasoning.efforts);
});

test('DeepSeek choices retain their individual sources and use the configured DSH default', async () => {
  const options = await issueModels({ models: async () => catalog }, { agent: 'deepseek', project });
  assert.deepEqual(options.models.map((model: any) => model.id), ['deepseek-official:same', 'custom:same']);
  assert.deepEqual(options.selection, { provider: 'deepseek-official', model: 'same', reasoningEffort: 'low' });
  const invalid = await issueModels({ models() { throw new Error('Must not read'); } }, { agent: 'codex', project: { name: 'x', path: 'relative' } });
  assert.equal(invalid.code, 'invalid_arguments');
});

test('an unavailable configured default keeps the available model choices without silently choosing a different model', async () => {
  const options = await issueModels({
    models: async () => catalog, defaults: async () => ({ model: 'not-listed' }),
  }, { agent: 'codex', project });
  assert.equal(options.outcome, 'success');
  assert.equal(options.selection, null);
  assert.deepEqual(options.models.map((model: any) => model.model), ['cached', 'configured']);
});

function world(t: any) {
  const fake = fakeDsh({ catalog });
  const sessions = createAgentSessions({ dsh: fake.dsh });
  const issues = createIssues({ file: ':memory:' });
  const assignment = createAssignment({ issues, agentSessions: sessions });
  const api = createIssuesApi({
    issues, onAssign: (issue: any, options: any) => assignment.start(issue, options),
    onModels: (params: any) => issueModels(fake.dsh, params),
  });
  const board = createNativeBoard({
    issues: (action: string, args: any) => api.execute(action, args),
    projects: { list: async () => ({ outcome: 'success', projects: [project] }) },
    fail: (code: string) => { throw Object.assign(new Error(code), { code }); },
  });
  t.after(async () => { await assignment.dispose(); sessions.dispose(); issues.close(); });
  return { ...fake, sessions, issues, api, board, assignment };
}

test('phone creation applies its exact source, model and effort before the first prompt', async (t) => {
  const w = world(t);
  const selection = { provider: 'custom', model: 'same', reasoningEffort: 'high' };
  const made: any = await w.board.dispatch('issue.create', { title: 'Check', project, agent: 'deepseek', selection });
  assert.equal(made.outcome, 'success');
  assert.deepEqual(w.ofKind('selectModel')[0].slice(1), ['s1', selection]);
  assert.deepEqual(w.calls.filter(([name]: any) => ['selectModel', 'prompt'].includes(name)).map(([name]: any) => name), ['selectModel', 'prompt']);
  const oldOptions: any = await w.board.dispatch('issue.options', {});
  assert.equal(oldOptions.modelSelection, undefined);
  const newOptions: any = await w.board.dispatch('issue.options', {}, { client: { capabilities: ['issues.models'] } });
  assert.equal(newOptions.modelSelection, true);
  assert.equal((await w.board.dispatch('issue.models', { agent: 'codex', project })).outcome, 'success');
});

test('attachment preparation retains the selection and assigns only after it succeeds', async (t) => {
  const w = world(t);
  const selection = { provider: 'codex', model: 'configured', reasoningEffort: 'high' };
  const made = await createWithAttachments({
    fields: { title: 'Picture', project, agent: 'codex' }, selection,
    add: (fields: any, selection: any) => w.api.execute('add', { fields, selection }),
    prepare: async () => {
      assert.equal(w.ofKind('createSession').length, 0);
      return { outcome: 'success' };
    },
    assign: (id: number, agent: string, selection: any) => w.api.execute('assign', { id, agent, selection }),
  });
  assert.equal(made.outcome, 'success');
  assert.deepEqual(w.ofKind('selectModel')[0].slice(1), ['s1', selection]);
});

test('a stale provider or unsupported effort never starts a session', async (t) => {
  const w = world(t);
  const invalid: any = await w.api.execute('add', {
    fields: { title: 'x', project, agent: 'codex' },
    selection: { provider: 'custom', model: 'same' },
  });
  assert.equal(invalid.code, 'invalid_model');
  assert.equal(w.issues.counts().total, 0);
  const started = await w.sessions.start({
    agent: 'codex', cwd: project.path, firstMessage: 'x',
    selection: { provider: 'codex', model: 'configured', reasoningEffort: 'unsupported' },
  });
  assert.equal(started.code, 'invalid_model');
  assert.equal(w.ofKind('createSession').length, 0);
});

test('an initial start failure preserves the selected model and effort for the retry', async (t) => {
  const w = world(t);
  const selection = { provider: 'codex', model: 'configured', reasoningEffort: 'high' };
  w.failures.set('setAccess', new Error('Temporarily unavailable'));
  const made: any = await w.api.execute('add', { fields: { title: 'Retry', project, agent: 'codex' }, selection });
  assert.equal(made.outcome, 'success');
  assert.deepEqual(w.issues.initialSelection(made.issue.id), selection);
  assert.equal(w.issues.get(made.issue.id).issue.session, null);
  w.failures.delete('setAccess');
  assert.equal((await w.assignment.start(w.issues.get(made.issue.id).issue)).outcome, 'success');
  assert.deepEqual(w.ofKind('selectModel').map((call: any) => call[2]), [selection, selection]);
  assert.equal(w.ofKind('prompt').length, 1);
});
