import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { understands } from './native-client.mjs';
import { listDelta, listSnapshot } from './native-list-delta.mjs';
import { nativeLocale } from './native-locale.mjs';
import { CONVERSATION_SYNC } from './native-conversation-sync.mjs';
import { withAbort } from './providers/async.mjs';

export const BOARD_SYNC = 'board.sync';
export const BOARD_MESSAGES = 'board.messages';
export const BOARD_LIST = { tab: 'all', layout: 'chat', filterData: true };
export const isBoardList = (params) => params.tab === BOARD_LIST.tab && params.layout === BOARD_LIST.layout && params.filterData === true;
const MAX_BATCH_BYTES = 32 * 1024;
const MAX_HISTORY_BYTES = 1024 * 1024;
const BOARD_RECHECK_MS = 30_000;
const MAX_MESSAGE_READS = 6;
const MESSAGE_READ_MS = 15_000;
const MESSAGE_RETRY_MS = 2_000;

/** One current board and an ordered log of changes per presentation, shared by paired connections. */
export function createNativeBoardSync(readBoard, { keep = 256, readMessage, onUpdate, now = Date.now } = {}) {
  const streams = new Map();
  const stop = new AbortController();
  let revision = 0;
  const messageRecords = (connection) => Boolean(readMessage && understands(connection.client, BOARD_MESSAGES));
  const streamKey = (connection) =>
    `${nativeLocale()}:${understands(connection.client, 'board.latest')}:${understands(connection.client, CONVERSATION_SYNC)}:${messageRecords(connection)}`;

  function withMessages(stream, source) {
    const requested = new Map();
    const conversations = source.map((row) => {
      if (!row.sessionId || !row.messageRead) return row;
      const before = stream.rows?.json.get(row.id);
      const previous = before && JSON.parse(before);
      const sameSession = previous?.sessionId === row.sessionId;
      const kept = sameSession ? previous.messageEntries : undefined;
      const changed = stream.rows && (!sameSession || previous.previewSeq !== row.previewSeq);
      const incoming = row.messageRead.kind === 'message' ? row.readSeq : undefined;
      const positions = [...new Set([row.previewSeq, incoming])].filter((seq) => Number.isSafeInteger(seq) && seq >= 0);
      const messageEntries = [];
      for (const seq of positions) {
        const held = kept?.find((entry) => entry.seq === seq);
        if (held) { messageEntries.push(held); continue; }
        // Old read conversations start with just the list summary. Changes
        // and unread replies carry the same entry the history would render.
        if (!(row.unread && seq === incoming) && !(changed && seq === row.previewSeq)) continue;
        const key = JSON.stringify([row.sessionId, seq]);
        const message = requested.get(key) ?? stream.messages.get(key) ?? stream.reading.get(key)
          ?? { sessionId: row.sessionId, seq };
        requested.set(key, message);
        if (message.entry) messageEntries.push(message.entry);
      }
      const { unread: _unread, preview: summary, receivedAt: at, ...fields } = row;
      let preview = summary;
      let receivedAt = at;
      const pendingPreview = row.previewSeq !== undefined && (changed || row.unread && row.previewSeq === incoming);
      if (pendingPreview && !messageEntries.some((entry) => entry.seq === row.previewSeq)) {
        // A preview for a newly observed position waits for its message.
        fields.previewSeq = sameSession ? previous.previewSeq : undefined;
        fields.previewEntryId = sameSession ? previous.previewEntryId : undefined;
        preview = sameSession ? previous.preview ?? '' : '';
        receivedAt = sameSession ? previous.receivedAt ?? 0 : 0;
        const old = kept?.find((entry) => entry.seq === fields.previewSeq);
        if (old && !messageEntries.some((entry) => entry.id === old.id)) messageEntries.push(old);
      }
      const hasLatest = messageEntries.some((entry) => entry.seq === fields.previewSeq);
      return { ...fields, ...(!hasLatest ? { preview, receivedAt } : {}), messageEntries };
    });
    return { conversations, requested };
  }

  function readMessages(stream) {
    for (const [key, message] of stream.messages) {
      if (stop.signal.aborted || stream.reading.size >= MAX_MESSAGE_READS) return;
      if (message.entry || message.retryAt > now() || stream.reading.has(key)) continue;
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(MESSAGE_READ_MS)]);
      stream.reading.set(key, message);
      const reading = Promise.resolve().then(() => readMessage(message.sessionId, message.seq, signal));
      void withAbort(reading, signal).catch(() => undefined).then((entry) => {
        stream.reading.delete(key);
        if (stop.signal.aborted) return;
        if (entry) {
          message.entry = entry;
          if (stream.messages.get(key) === message && !stream.messagesDirty) {
            stream.messagesDirty = true;
            onUpdate?.();
          }
        } else {
          message.retryAt = now() + MESSAGE_RETRY_MS;
        }
        readMessages(stream);
      });
    }
  }

  function publish(stream, answer) {
    const { conversations: source, ...metadata } = answer ?? {};
    if (answer?.outcome !== 'success' || !Array.isArray(source)) {
      throw Object.assign(new Error('Board snapshot unavailable'), { code: 'UPSTREAM_UNAVAILABLE' });
    }
    const { conversations, requested } = stream.messages ? withMessages(stream, source) : { conversations: source };
    if (requested) {
      const time = (row) => row.messageEntries?.find((entry) => entry.seq === row.previewSeq)?.time
        ?? (row.receivedAt || row.issue?.createdAt || 0);
      conversations.sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id, 'en'));
    }
    const rows = listSnapshot(conversations);
    if (!rows) {
      throw Object.assign(new Error('Board snapshot unavailable'), { code: 'UPSTREAM_UNAVAILABLE' });
    }
    const previousSequence = stream.sequence;
    if (stream.rows) {
      const delta = listDelta(stream.rows, conversations, rows);
      if (delta.upserts.length || delta.removed.length || JSON.stringify(stream.metadata) !== JSON.stringify(metadata)) {
        for (const upsert of delta.upserts) {
          const raw = stream.rows.json.get(upsert.row.id);
          if (!raw || !upsert.row.messageEntries) continue;
          const before = JSON.parse(raw);
          if (before.sessionId === upsert.row.sessionId &&
            JSON.stringify(before.messageEntries) === JSON.stringify(upsert.row.messageEntries)) {
            const { messageEntries: _unchanged, ...row } = upsert.row;
            upsert.row = row;
          }
        }
        const encoded = JSON.stringify({ delta, metadata });
        const bytes = Buffer.byteLength(encoded);
        stream.sequence++;
        stream.history.push({ ...JSON.parse(encoded), bytes });
        stream.bytes += bytes;
        while (stream.history.length > keep || stream.bytes > MAX_HISTORY_BYTES) {
          stream.bytes -= stream.history.shift().bytes;
        }
      }
    }
    stream.rows = rows;
    stream.metadata = structuredClone(metadata);
    if (requested) {
      stream.messages = requested;
      stream.source = answer;
      stream.messagesDirty = false;
      readMessages(stream);
    }
    return stream.sequence !== previousSequence;
  }

  function refresh(stream, connection) {
    if (!stream.flight) {
      const reading = revision;
      stream.flight = Promise.resolve().then(() => readBoard(connection)).then((answer) => {
        stop.signal.throwIfAborted();
        const updated = publish(stream, stream.messages ? structuredClone(answer) : answer);
        stream.revision = reading;
        if (updated) onUpdate?.();
      }).finally(() => {
        stream.flight = null;
        stream.recheckAt = now() + BOARD_RECHECK_MS;
      });
    }
    return stream.flight;
  }

  async function current(connection) {
    stop.signal.throwIfAborted();
    const key = streamKey(connection);
    let stream = streams.get(key);
    if (!stream) {
      stream = { id: randomUUID(), sequence: 0, history: [], bytes: 0, revision: -1 };
      if (messageRecords(connection)) {
        stream.messages = new Map();
        stream.reading = new Map();
      }
      streams.set(key, stream);
    }
    const wanted = revision;
    while (stream.revision < wanted) await refresh(stream, connection);
    // Cold DSH activity may become available without a live change. Recheck it
    // in the background without holding a response for a current cursor.
    if (now() >= stream.recheckAt) void refresh(stream, connection).catch(() => {});
    if (stream.messagesDirty) publish(stream, stream.source);
    else if (stream.messages?.size) readMessages(stream);
    return stream;
  }

  const cursorAt = (stream, sequence) => `${stream.id}:${sequence}`;
  function replay(stream, cursor) {
    if (typeof cursor !== 'string' || !cursor.startsWith(`${stream.id}:`)) return null;
    const suffix = cursor.slice(stream.id.length + 1);
    const from = Number(suffix);
    const start = stream.sequence - stream.history.length;
    if (String(from) !== suffix || !Number.isSafeInteger(from) || from < start || from > stream.sequence) return null;
    if (from === stream.sequence) return { outcome: 'success', tab: BOARD_LIST.tab, unchanged: true, syncCursor: cursor };

    const patches = [];
    let bytes = 0;
    let metadata;
    for (const change of stream.history.slice(from - start)) {
      if (patches.length && bytes + change.bytes > MAX_BATCH_BYTES) break;
      patches.push(change.delta);
      bytes += change.bytes;
      metadata = change.metadata;
    }
    const through = from + patches.length;
    return { ...metadata, syncBase: cursor, syncCursor: cursorAt(stream, through), patches };
  }

  return {
    changed() { revision++; },
    async read(connection, cursor) {
      const stream = await current(connection);
      return replay(stream, cursor) ?? {
        ...stream.metadata, conversations: stream.rows.order.map((id) => JSON.parse(stream.rows.json.get(id))),
        syncCursor: cursorAt(stream, stream.sequence),
      };
    },
    async poll(connection, cursor) {
      const stream = streams.get(streamKey(connection));
      if (!stream || !cursor.startsWith(`${stream.id}:`)) return { syncBase: cursor, reset: true };
      const reply = replay(await current(connection), cursor);
      return reply ? (reply.unchanged ? null : reply) : { syncBase: cursor, reset: true };
    },
    close() { stop.abort(); streams.clear(); },
  };
}
