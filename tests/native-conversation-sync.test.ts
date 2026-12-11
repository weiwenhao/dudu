import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { CONVERSATION_SYNC, createConversationSync } from '../host/native-conversation-sync.mjs';
import { createNativeServer } from '../host/native-server.mjs';

test('the watched conversation replays an unacknowledged message change and resets a disjoint window', async (t) => {
  const watchId = randomUUID();
  const first = { id: 'first', seq: 8, text: 'Previous message' };
  const reply = { id: 'reply', seq: 12, text: 'New reply' };
  let current = { session: { id: 'session' }, transcript: {
    synchronized: true, entries: [first], beforeSeq: 5, throughSeq: 8, hasMore: true,
    turns: [], tools: {}, live: { id: 'attempt', text: 'Writing' } as { id: string, text: string } | undefined,
  } };
  const sync = createConversationSync(watchId, current, undefined, () => current);
  const token = 't'.repeat(43);
  const server = await createNativeServer({
    host: '127.0.0.1', port: 0, computer: { id: 'computer', name: 'Computer' },
    pairingStore: { authenticate: async (value) => value === token ? 'phone' : undefined, proof: () => '' },
    capabilities: [CONVERSATION_SYNC],
    async dispatch(_method, _params, connection) {
      connection.nativeConversationSync = sync;
      return sync.initial;
    },
  });
  t.after(() => server.close());
  async function post(route: string, body: object) {
    const response = await fetch(`${server.address}/api/v1/${route}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const poll = (conversationCursor: string) => post('events', { cursor: 0, waitMs: 0, conversationCursor });
  assert.ok(!(await post('connect', {})).capabilities.includes(CONVERSATION_SYNC));
  assert.ok((await post('connect', { capabilities: [CONVERSATION_SYNC] })).capabilities.includes(CONVERSATION_SYNC));
  const initial = (await post('request', { id: randomUUID(), method: 'session.watch', params: { id: 'session', watchId } })).result;
  const start = initial.conversationCursor;
  assert.equal((await poll(start)).conversation, undefined);

  current = { ...current, transcript: { ...current.transcript, live: { id: 'attempt', text: 'Writing more' } } };
  sync.changed();
  const writing = (await poll(start)).conversation;
  assert.deepEqual(writing.transcript.entries, []);
  assert.deepEqual(writing.transcript.live, { id: 'attempt', textAppend: ' more' });

  current = { ...current, transcript: { ...current.transcript, throughSeq: 12, entries: [first, reply], live: undefined } };
  sync.changed();
  assert.deepEqual((await poll(start)).conversation, writing, 'a lost poll can be replayed before advancing to newer messages');
  const appended = (await poll(writing.conversationCursor)).conversation;
  assert.equal(appended.syncBase, writing.conversationCursor);
  assert.deepEqual(appended.transcript.entries, [reply]);
  assert.equal(appended.transcript.live, undefined);
  assert.equal((await poll(appended.conversationCursor)).conversation, undefined);
  const resumed = createConversationSync(randomUUID(), current, 8, () => current).initial;
  assert.equal(resumed.transcript.incremental, true);
  assert.deepEqual(resumed.transcript.entries, [reply], 'a new watch continues from cached message coverage');
  const anchored = createConversationSync(randomUUID(), current, 12, () => current, 12).initial;
  assert.deepEqual(anchored.transcript.entries, [reply], 'an exact opening message also survives the resume cut');

  current = { ...current, transcript: { ...current.transcript, beforeSeq: 40, throughSeq: 50,
    entries: [{ id: 'latest', seq: 50, text: 'After a long disconnect' }] } };
  sync.changed();
  const fresh = (await poll(appended.conversationCursor)).conversation;
  assert.equal(fresh.transcript.incremental, undefined);
  assert.equal(fresh.transcript.beforeSeq, 40);
  assert.deepEqual((await poll(start)).conversation, { syncBase: start, reset: true });
});
