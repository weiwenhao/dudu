import { useLayoutEffect, useRef, useState } from 'react';
import { retrySessionLoad } from '../lib/startup-grace.js';

/** Importing a native TUI session changes its stored key, while the retained DSH conversation stays the same. */
export function retainedSessionIdentity(issue, attempt, current = null) {
  if (current?.issueId === issue.id && current.attempt === attempt && current.reference?.sessionId
    && issue.session === `dsh:${current.reference.sessionId}`) return current.identity;
  return `${issue.id}:${issue.session ?? ''}:${attempt}`;
}

/** Own only the visible preview reference; the host-history cache owns its separate reference. */
export function watchRetainedSession(issue, resolve, actions, receive, { cached = true } = {}) {
  let retained;
  let sessionId;
  let stage;
  const began = Date.now();
  const controller = new AbortController();
  const release = () => { retained?.release(); retained = undefined; };
  // No titles, prompts, paths or raw upstream error text go into the renderer diagnostic.
  const report = (error) => {
    try {
      actions.sessionOpenFailed?.({
        stage, issueId: issue.id,
        ...(/^[A-Za-z0-9_-]{1,160}$/.test(sessionId ?? '') ? { sessionId } : {}),
        elapsedMs: Math.max(0, Date.now() - began),
        reason: error?.name === 'TimeoutError' ? 'timeout' : error?.name === 'AbortError' ? 'cancelled' : 'open_failed',
      });
    } catch { /* Diagnostics must not affect loading. */ }
  };
  const publish = () => receive({ reference: retained ?? null, failed: false });
  void retrySessionLoad(async (signal, attempt) => {
    stage = 'resume';
    sessionId = undefined;
    try {
      // Only a ready generation in DSH's live unarchived set can be shown now.
      if (cached && attempt === 0) {
        retained = actions.retainCachedSession?.(issue);
        if (retained) publish();
      }
      // Resume still records the owner's touch and checks the current assignment.
      const target = await resolve(issue, { signal });
      signal.throwIfAborted();
      sessionId = target.sessionId;
      stage = 'history';
      if (retained?.sessionId === target.sessionId) await retained.ready;
      else {
        const next = await actions.retainSession(target, { signal, issue, onStage: (value) => { stage = value; } });
        if (signal.aborted) { next.release(); signal.throwIfAborted(); }
        release();
        retained = next;
        publish();
      }
    } catch (error) {
      if (!signal.aborted && retained) {
        // A failed restore can no longer vouch for a cached composer while the next attempt waits.
        release();
        publish();
      }
      if (!signal.aborted) report(error);
      throw error;
    }
  }, { signal: controller.signal }).catch((error) => {
    if (controller.signal.aborted) return;
    release();
    report(error);
    receive({ reference: null, failed: true });
  });
  return () => { controller.abort(); release(); };
}

/** Polling an issue's title/state must never release and resume its already-open composer. */
export function useRetainedSession(issue, resolveSession, actions, attempt = 0) {
  const [state, setState] = useState(null);
  const identity = retainedSessionIdentity(issue, attempt, state?.actions === actions ? state : null);
  const resolution = useRef(null);
  useLayoutEffect(() => { resolution.current = { issue, resolveSession }; });
  useLayoutEffect(() => {
    const { issue: openingIssue, resolveSession: resolve } = resolution.current;
    return watchRetainedSession(openingIssue, resolve, actions,
      value => setState({ identity, actions, issueId: openingIssue.id, attempt, ...value }), { cached: attempt === 0 });
  }, [identity, actions, attempt]);
  return state?.identity === identity && state.actions === actions ? state : { reference: null, failed: false };
}
