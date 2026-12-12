// DSH's own context-occupancy ring reads an adapter-declared contextWindow that, for every harness-bridged
// provider (Claude, Codex, Pi and the nine behind universal.mjs), host/providers/harness-bridge.mjs pins to
// a sentinel on purpose: DSH's own auto-compaction must never fire on DSH's own ever-growing replay of a
// harness-bridged conversation (it is not what the harness itself actually holds, and this has broken a real
// long session before). That leaves DSH's own ring permanently near 0% for these sessions, and only these.
//
// The composer wrapper hides that host-only reading; this pill draws the real harness reading separately.

export function composerProjection(useProjection) {
  return (key, select, ...options) => {
    if (key !== 'contextPressure') return useProjection(key, select, ...options);
    return useProjection(key, (value) => {
      const pressure = value?.contextWindow === Number.MAX_SAFE_INTEGER ? undefined : value;
      return select ? select(pressure) : pressure;
    }, ...options);
  };
}

const HARNESS = new Set(['claude', 'codex', 'pi', 'grok', 'kimi', 'opencode', 'antigravity', 'codebuddy', 'devin', 'factory', 'qwen', 'qoder']);
const POLL_MS = 3000;
const RADIUS = 5.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

const STYLE = `
.dudu-contextPill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary, 0px));font-variant-numeric:tabular-nums;white-space:nowrap}
.dudu-contextPill svg{width:14px;height:14px;flex:none}
.dudu-contextTrack{fill:none;stroke:var(--dsw-alias-border-l3);stroke-width:2}
.dudu-contextFill{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:2;stroke-linecap:round}
`;

function ContextUsagePill({ createElement: h, useState, useEffect, request, useProjection, sessionId }) {
  const selection = useProjection('modelSelection');
  const { provider, model } = selection?.lastUsed ?? {};
  const [sample, setSample] = useState(null);

  useEffect(() => {
    if (!sessionId || !HARNESS.has(provider) || !model) return undefined;
    const controller = new AbortController();
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const { contextWindow, usedTokens } = await request('context-usage/get', { sessionId, provider, model }, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const reading = Number.isSafeInteger(contextWindow) && contextWindow > 0 && contextWindow < Number.MAX_SAFE_INTEGER
          && Number.isFinite(usedTokens) && usedTokens >= 0 ? { contextWindow, usedTokens } : null;
        setSample({ sessionId, provider, model, reading });
      } catch { /* a missed poll just keeps the previous reading until the next tick */ }
      finally { inFlight = false; }
    };
    void poll();
    const timer = setInterval(poll, POLL_MS);
    return () => { controller.abort(); clearInterval(timer); };
  }, [sessionId, provider, model]);

  const reading = sample?.sessionId === sessionId && sample?.provider === provider && sample?.model === model
    ? sample?.reading : null;
  if (!reading) return null;
  const percent = Math.min(100, Math.round((reading.usedTokens / reading.contextWindow) * 100));
  return h('span', { className: 'dudu-contextPill', 'data-composer-stat': 'dudu-context' }, [
    h('svg', { key: 'ring', viewBox: '0 0 14 14', 'aria-hidden': true }, [
      h('circle', { key: 'track', className: 'dudu-contextTrack', cx: 7, cy: 7, r: RADIUS }),
      h('circle', {
        key: 'fill', className: 'dudu-contextFill', cx: 7, cy: 7, r: RADIUS,
        style: { strokeDasharray: `${CIRCUMFERENCE * percent / 100} ${CIRCUMFERENCE}`, transform: 'rotate(-90deg)', transformOrigin: '7px 7px' },
      }),
    ]),
    h('span', { key: 'percent' }, `${percent}%`),
  ]);
}

export function installContextUsage(ctx, { createElement: h, useState, useEffect }, request) {
  const style = document.createElement('style');
  style.textContent = STYLE;
  document.head.appendChild(style);
  const disposeSlot = ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'dudu:context', order: 2, registrant: 'dudu:context-usage',
    inject: (sessionId) => ({ sessionId }),
  }, (props) => h(ContextUsagePill, { ...props, createElement: h, useState, useEffect, request })));
  return () => { disposeSlot(); style.remove(); };
}
