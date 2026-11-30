import { abortable } from './abortable.js';

// The plugin answers nothing for a few seconds after DSH starts or the plugin is updated, and the page can open in that gap. A read that has never worked
// therefore keeps the loading state it already has and asks again every second, and is called failed only after STARTUP_GRACE_MS. A read that has worked
// keeps what it has; the polls that follow bring a later failure back on their own.
export const STARTUP_GRACE_MS = 45_000;
export const STARTUP_RETRY_MS = 1000;

const wait = (ms, signal) => new Promise((resolve) => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

/** Runs `run` until it works, for at most `graceMs`; the last failure is thrown once the time is up, or when `signal` aborts. */
export async function untilStarted(run, { graceMs = STARTUP_GRACE_MS, retryMs = STARTUP_RETRY_MS, signal } = {}) {
  const deadline = Date.now() + graceMs;
  for (;;) {
    try { return await run(); } catch (error) {
      if (signal?.aborted || Date.now() + retryMs > deadline) throw error;
    }
    await wait(retryMs, signal);
    signal?.throwIfAborted();
  }
}

const SESSION_RETRY_DELAYS = [1000, 2000, 4000, 4000, 8000, 16_000, 32_000];

/** One minute covers the attempts and the waits, including a read that never settles. */
export async function retrySessionLoad(load, { signal } = {}) {
  signal?.throwIfAborted();
  const deadline = new AbortController();
  const loading = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new DOMException('Session loading timed out', 'TimeoutError')), 60_000);
  try {
    for (let attempt = 0; ; attempt++) {
      loading.throwIfAborted();
      try { return await abortable(load(loading, attempt), loading); }
      catch { loading.throwIfAborted(); }
      await wait(SESSION_RETRY_DELAYS[Math.min(attempt, SESSION_RETRY_DELAYS.length - 1)], loading);
    }
  } finally {
    clearTimeout(timer);
  }
}
