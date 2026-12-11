import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createNativeBoardSync, BOARD_LIST, BOARD_MESSAGES, BOARD_SYNC } from '../host/native-board-sync.mjs';
import { createNativeBridge } from '../host/native-bridge.mjs';
import { applyListDelta } from '../host/native-list-delta.mjs';
import { createNativeServer } from '../host/native-server.mjs';
import { deferred } from '../host/providers/async.mjs';

test('a board cursor resumes on a fresh connection and legacy phones keep their board contract', async (t) => {
  const first = { id: 'issue:1', preview: 'before' };
  const second = { id: 'issue:2', preview: 'second' };
  let rows = [first, second];
  let reads = 0;
  const bridge = createNativeBridge({
    rpc: { async call() { return {}; }, async *open() {} },
    board: { home: { list: () => {
      reads++;
      return { outcome: 'success', tab: 'all', conversations: rows, unreadCount: 1, pins: [] };
    } } },
  });
  const token = 't'.repeat(43);
  const server = await createNativeServer({
    host: '127.0.0.1', port: 0,
    computer: { id: 'computer', name: 'Computer' },
    pairingStore: { authenticate: async (value) => value === token ? 'phone' : undefined, proof: () => '' },
    dispatch: bridge.dispatch, onDisconnect: bridge.closeConnection,
    readBoardUpdate: bridge.boardSync.poll, capabilities: [BOARD_SYNC],
  });
  t.after(() => server.close());
  async function post(path: string, body: object, authorized = true) {
    const response = await fetch(`${server.address}/api/v1/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authorized ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, value: await response.json() };
  }
  const connect = async (capabilities: string[]) => (await post('connect', { capabilities })).value;
  const read = async (params: object) => {
    const reply = (await post('request', { id: randomUUID(), method: 'board.list', params: { ...BOARD_LIST, ...params } })).value;
    assert.equal(reply.ok, true);
    return reply.result;
  };
  const poll = async (boardCursor: string) => (await post('events', { cursor: 0, waitMs: 0, boardCursor })).value;

  assert.ok(!(await connect([])).capabilities.includes(BOARD_SYNC));
  assert.deepEqual(await read({ sync: true }), { outcome: 'success', tab: 'all', conversations: rows, unreadCount: 1, pins: [] });
  assert.deepEqual(await poll('ignored by legacy clients'), { cursor: 0, events: [] });
  await connect(['board.version']);
  const versioned = await read({});
  assert.equal(typeof versioned.version, 'string');
  assert.equal((await read({ known: versioned.version })).unchanged, true);

  const modern = [BOARD_SYNC, 'board.version', 'board.latest'];
  assert.ok((await connect(modern)).capabilities.includes(BOARD_SYNC));
  const snapshot = await read({ sync: true });
  assert.equal(snapshot.version, undefined);
  assert.equal(typeof snapshot.syncCursor, 'string');
  const beforePoll = reads;
  assert.deepEqual(await poll(snapshot.syncCursor), { cursor: 0, events: [] });
  assert.equal(reads, beforePoll);
  assert.equal((await read({ sync: true, syncCursor: snapshot.syncCursor })).unchanged, true);
  assert.equal(reads, beforePoll, 'a current cursor does not regenerate the board');

  rows = [second, { ...first, preview: 'after' }];
  bridge.boardSync.changed();
  const update = (await poll(snapshot.syncCursor)).board;
  assert.equal(update.syncBase, snapshot.syncCursor);
  assert.equal(update.conversations, undefined);
  assert.deepEqual(update.patches[0].upserts.map(({ row }) => row.id), ['issue:1']);
  assert.deepEqual(applyListDelta(snapshot.conversations, update.patches[0]), rows);

  // The response was lost and the phone reconnects with its saved snapshot. A second edit
  // removes a row. Both edits remain replayable even though the connection cursor is zero.
  await post('disconnect', {});
  rows = [rows[1]];
  bridge.boardSync.changed();
  await connect(modern);
  const resumed = await poll(snapshot.syncCursor);
  assert.equal(resumed.cursor, 0);
  assert.deepEqual(resumed.events, []);
  assert.equal(resumed.board.patches.length, 2);
  assert.deepEqual(resumed.board.patches[1].removed, ['issue:2']);
  assert.deepEqual(resumed.board.patches.reduce(applyListDelta, snapshot.conversations), rows);
  assert.equal((await read({ sync: true, syncCursor: resumed.board.syncCursor })).unchanged, true);
  assert.equal((await post('events', { cursor: 0, waitMs: 0, boardCursor: snapshot.syncCursor }, false)).status, 401);
});

test('an expired board cursor asks for a new snapshot and retained edits remain independent', async () => {
  const connection = { client: { capabilities: [BOARD_SYNC] } };
  const row = { id: 'assistant', preview: 'first' };
  const board = createNativeBoardSync(() => ({
    outcome: 'success', tab: 'all', conversations: [row], pins: [], unreadCount: 0,
  }), { keep: 2 });
  const initial = await board.read(connection);
  row.preview = 'second';
  board.changed();
  const second = await board.poll(connection, initial.syncCursor);
  row.preview = 'first';
  board.changed();
  const third = await board.poll(connection, initial.syncCursor);
  assert.deepEqual(third.patches.map(({ upserts }) => upserts[0].row.preview), ['second', 'first']);
  assert.notEqual(third.syncCursor, initial.syncCursor);
  row.preview = 'fourth';
  board.changed();
  const reset = await board.poll(connection, initial.syncCursor);
  assert.deepEqual(reset, { syncBase: initial.syncCursor, reset: true });
  assert.deepEqual((await board.poll(connection, second.syncCursor)).patches.map(({ upserts }) => upserts[0].row.preview), ['first', 'fourth']);
  const fresh = await board.read(connection, initial.syncCursor);
  assert.deepEqual(fresh.conversations, [row]);
});

test('a slow board message does not hold other rows and read and pin changes keep the same entry', async () => {
  const connection = { client: { capabilities: [BOARD_SYNC, BOARD_MESSAGES] } };
  const legacy = { client: { capabilities: [BOARD_SYNC] } };
  const initial = {
    id: 'issue:1', sessionId: 'chat', preview: 'Old', previewSeq: 8, previewEntryId: 'old', receivedAt: 1, readSeq: 8, unread: false,
    messageRead: { through: 8, manual: false, kind: 'message' },
  };
  const other = { ...initial, id: 'issue:2', sessionId: 'other' };
  let row = initial;
  let otherRow = other;
  const reply = { id: 'reply', seq: 12, type: 'assistant', time: 2, text: 'A new reply' };
  const otherReply = { id: 'other-reply', seq: 13, type: 'assistant', time: 3, text: 'A different reply' };
  const slow = deferred();
  const quick = deferred();
  let updated = deferred();
  const asked: [string, number][] = [];
  let reads = 0;
  const sync = createNativeBoardSync((viewer) => {
    reads++;
    const conversations = [row, otherRow];
    return {
      outcome: 'success', tab: 'all', pins: [],
      conversations: viewer === legacy ? conversations.map(({ messageRead: _messageRead, ...old }) => old) : conversations,
    };
  }, {
    onUpdate: () => updated.resolve(),
    readMessage(session, seq) {
      asked.push([session, seq]);
      return session === 'chat' ? slow.promise : quick.promise;
    },
  });
  const start = await sync.read(connection);
  assert.deepEqual(asked, [], 'a read archive begins with just its summary');
  assert.deepEqual(start.conversations[0].messageEntries, []);

  row = { ...initial, preview: 'A preview of the new reply', previewSeq: 12, previewEntryId: reply.id, receivedAt: 2, readSeq: 12, unread: true };
  otherRow = { ...other, preview: 'Other preview', previewSeq: 13, receivedAt: 3, readSeq: 13, unread: true };
  sync.changed();
  const waiting = await sync.poll(connection, start.syncCursor);
  assert.equal(waiting.patches[0].upserts[0].row.preview, 'Old', 'the list holds its prior message until the new one arrives');
  assert.equal(waiting.patches[0].upserts[0].row.previewEntryId, 'old');
  assert.equal(waiting.patches[0].upserts[0].row.messageEntries, undefined);
  assert.equal((await sync.read(connection, waiting.syncCursor)).unchanged, true);
  assert.equal(reads, 2);

  updated = deferred();
  quick.resolve(otherReply);
  await updated.promise;
  const first = await sync.read(connection, waiting.syncCursor);
  assert.deepEqual(first.patches[0].upserts.map(({ row }) => row.id), [other.id]);
  assert.deepEqual(first.patches[0].upserts[0].row.messageEntries, [otherReply]);
  assert.equal(reads, 2, 'completing a message does not reload the board');

  updated = deferred();
  slow.resolve(reply);
  await updated.promise;
  const arrived = await sync.read(connection, first.syncCursor);
  assert.deepEqual(arrived.patches[0].upserts.map(({ row }) => row.id), [initial.id]);
  const delivered = arrived.patches[0].upserts[0].row;
  assert.deepEqual(delivered.messageEntries, [reply]);
  assert.equal(delivered.preview, undefined);
  assert.equal(delivered.unread, undefined);
  assert.equal(delivered.messageRead.through, 8);

  row = { ...row, unread: false, pinned: true, messageRead: { ...row.messageRead, through: 12 } };
  sync.changed();
  const receipt = await sync.read(connection, arrived.syncCursor);
  assert.equal(receipt.conversations, undefined);
  assert.deepEqual(receipt.patches[0].upserts.map(({ row }) => row.id), [initial.id]);
  assert.equal(receipt.patches[0].upserts[0].row.messageEntries, undefined);
  assert.equal(receipt.patches[0].upserts[0].row.messageRead.through, 12);
  assert.equal(receipt.patches[0].upserts[0].row.pinned, true);
  assert.deepEqual((await sync.read(connection)).conversations.find(({ id }) => id === initial.id).messageEntries, [reply]);
  assert.deepEqual(asked, [['chat', 12], ['other', 13]]);
  const old = await sync.read(legacy);
  assert.equal(old.conversations[0].preview, row.preview);
  assert.equal(old.conversations[0].unread, false);
});
