// DSH's own context-occupancy ring reads an adapter-declared contextWindow that, for every harness-bridged
// provider (Claude, Codex, Pi and the nine behind universal.mjs), host/providers/harness-bridge.mjs pins to
// a sentinel on purpose: DSH's own auto-compaction must never fire on DSH's own ever-growing replay of a
// harness-bridged conversation (it is not what the harness itself actually holds, and this has broken a real
// long session before). That leaves DSH's own ring permanently near 0% for these sessions, and only these.
//
// This pill reads the real numbers from host/providers/context-usage.mjs over its own small poll instead, and
// only replaces DSH's own ring while the session's current provider is one of ours: a native DSH session (no
// harness bridge, so DSH's own ring is already correct there) is left exactly as DSH renders it.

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

function ContextUsagePill({ createElement: h, useState, useEffect, useRef, useProjection, sessionId }) {
  const selection = useProjection('modelSelection');
  const active = selection?.pending ?? selection?.lastUsed;
  const provider = active?.provider;
  const bridged = HARNESS.has(provider);
  const [reading, setReading] = useState(null);
  const rootRef = useRef(null);

  useEffect(() => {
    if (!sessionId || !bridged) { setReading(null); return undefined; }
    let cancelled = false;
    const poll = async () => {
      try {
        const response = await fetch('/api/dudu/context-usage/get', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }),
        });
        const data = await response.json().catch(() => ({}));
        if (!cancelled && Number.isFinite(data?.contextWindow) && data.contextWindow > 0 && Number.isFinite(data?.usedTokens)) {
          setReading({ contextWindow: data.contextWindow, usedTokens: data.usedTokens });
        }
      } catch { /* a missed poll just keeps the previous reading until the next tick */ }
    };
    void poll();
    const timer = setInterval(poll, POLL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [sessionId, bridged]);

  // DSH's own ring is the one sibling the dock slot renders without a `data-composer-stat` of its own
  // (StatsPills.tsx's pills both carry one); hide only it, only while this session is one of ours, and only
  // for this one dock instance, so a native DSH session's own ring is never touched.
  useEffect(() => {
    const native = rootRef.current?.parentElement?.querySelector(':scope > span:not([data-composer-stat])');
    if (!native || !bridged) return undefined;
    native.style.display = 'none';
    return () => { native.style.display = ''; };
  }, [bridged]);

  if (!bridged) return null;
  if (!reading) return h('span', { ref: rootRef, className: 'dudu-contextPill', 'data-composer-stat': 'dudu-context' });
  const percent = Math.min(100, Math.round((reading.usedTokens / reading.contextWindow) * 100));
  return h('span', { ref: rootRef, className: 'dudu-contextPill', 'data-composer-stat': 'dudu-context' }, [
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

/** Registers the pill; each mounted instance hides DSH's own ring beside it only while its own session is bridged. */
export function installContextUsage(ctx, { createElement: h, useState, useEffect, useRef }) {
  const style = document.createElement('style');
  style.textContent = STYLE;
  document.head.appendChild(style);
  const disposeSlot = ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'dudu:context', order: 2, registrant: 'dudu:context-usage',
    inject: (sessionId) => ({ sessionId }),
  }, (props) => h(ContextUsagePill, { ...props, createElement: h, useState, useEffect, useRef })));
  return () => { disposeSlot(); style.remove(); };
}
