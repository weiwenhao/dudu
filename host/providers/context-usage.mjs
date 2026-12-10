// A harness-bridged session (host/providers/harness-bridge.mjs) reports Number.MAX_SAFE_INTEGER as its
// contextWindow to DSH itself, so DSH's own auto-compaction never fires on DSH's own ever-growing replay
// of the conversation (see docs/compat-deprecations.md's long-session note). That sentinel is the only
// safe value DSH may read, but it leaves DSH's own context-occupancy ring permanently near 0%.
//
// This tracker keeps the real numbers on the side, outside DSH's session log and projections entirely, so
// a dudu-rendered indicator can show real occupancy without ever feeding a real number back to DSH's own
// compaction trigger. One singleton, shared by every provider's adapter instance.

const MAX_SESSIONS = 200;

/**
 * @param {{max?: number}} [options]
 */
export function createContextUsageTracker({ max = MAX_SESSIONS } = {}) {
  /** @type {Map<string, number>} `${providerId}:${modelId}` -> real context window, from the model catalog. */
  const capacityByModel = new Map();
  /** @type {Map<string, {providerId: string, contextWindow: number, usedTokens: number, updatedAt: number, byProvider: Map<string, {contextWindow: number, usedTokens: number}>}>} sessionId -> latest reading, and the last one of each provider that ran in it. */
  const bySession = new Map();

  const capacityKey = (providerId, modelId) => `${providerId}:${modelId}`;

  return {
    /** A model's real context window, read once per `resolveModel` call (cheap to repeat; last write wins). */
    recordCapacity(providerId, modelId, contextWindow) {
      if (!Number.isInteger(contextWindow) || contextWindow <= 0) return;
      capacityByModel.set(capacityKey(providerId, modelId), contextWindow);
    },
    /** The latest single request's prompt-side token count for one session, paired with its model's real capacity. */
    recordUsage(sessionId, providerId, modelId, usedTokens) {
      if (!sessionId || !Number.isFinite(usedTokens) || usedTokens < 0) return;
      const contextWindow = capacityByModel.get(capacityKey(providerId, modelId));
      if (contextWindow === undefined) return;
      if (!bySession.has(sessionId) && bySession.size >= max) {
        const oldest = bySession.keys().next().value;
        if (oldest !== undefined) bySession.delete(oldest);
      }
      // One reading per provider: T3 Code keeps it on each provider thread, so an agent that comes back to a conversation is
      // measured by its own last turn, not by the one that ran after it.
      const byProvider = bySession.get(sessionId)?.byProvider ?? new Map();
      byProvider.set(providerId, { contextWindow, usedTokens });
      bySession.set(sessionId, { providerId, contextWindow, usedTokens, updatedAt: Date.now(), byProvider });
    },
    /** A model's real context window, or undefined before its catalog was read. */
    capacityOf: (providerId, modelId) => capacityByModel.get(capacityKey(providerId, modelId)),
    /** T3's providerThread.contextUsage for a context handoff: the target's own last reading in this session, or null. */
    usageOf(sessionId, providerId) {
      const reading = bySession.get(sessionId)?.byProvider.get(providerId);
      return reading ? { usedTokens: reading.usedTokens, maxTokens: reading.contextWindow } : null;
    },
    /** `{contextWindow, usedTokens}`, or undefined before the first recorded request. */
    snapshotOf(sessionId) {
      const entry = bySession.get(sessionId);
      return entry ? { contextWindow: entry.contextWindow, usedTokens: entry.usedTokens } : undefined;
    },
  };
}

export const contextUsageTracker = createContextUsageTracker();

/** The route: `{ sessionId }` -> `{ contextWindow, usedTokens }`, or `{}` before the first recorded request. */
export async function handleContextUsage(tracker, request) {
  try {
    const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
    return Response.json(sessionId ? (tracker.snapshotOf(sessionId) ?? {}) : {}, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400, headers: { 'cache-control': 'no-store' } });
  }
}
