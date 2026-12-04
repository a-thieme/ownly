/**
 * Bounded in-memory ring of structured diagnostic events.
 *
 * Events are only recorded from explicit hooks (JS providers and the Go
 * `_ownly_diag_event` bridge). Console output is never captured here.
 * Nothing is persisted; the ring is lost on reload.
 */

export const DIAG_EVENT_LIMIT = 5000;

export type DiagEvent = {
  /** Monotonic sequence within this page/process */
  i: number;
  /** Wall clock ms since epoch */
  ts: number;
  /** Source layer: 'go' (WASM bridge) or 'js' */
  src: 'go' | 'js';
  /** Stage identifier, e.g. 'alo_delivered', 'yjs_persisted' */
  stage: string;
  [key: string]: unknown;
};

/* eslint-disable no-var */
declare global {
  var _ownly_diag_ring: { events: DiagEvent[]; next: number; dropped: number; started: number } | undefined;
  var _ownly_diag_event: ((evt: Record<string, unknown>) => void) | undefined;
}
/* eslint-enable no-var */

function ring() {
  globalThis._ownly_diag_ring ??= { events: [], next: 0, dropped: 0, started: Date.now() };
  return globalThis._ownly_diag_ring;
}

export function diagRecord(src: 'go' | 'js', stage: string, fields: Record<string, unknown> = {}) {
  try {
    const r = ring();
    const evt: DiagEvent = { ...fields, i: r.next++, ts: Date.now(), src, stage };
    r.events.push(evt);
    if (r.events.length > DIAG_EVENT_LIMIT) {
      const excess = r.events.length - DIAG_EVENT_LIMIT;
      r.events.splice(0, excess);
      r.dropped += excess;
    }
  } catch {
    // diagnostics must never break sync
  }
}

/** Install the global hook used by the Go WASM module. Idempotent. */
export function installDiagHook() {
  ring();
  globalThis._ownly_diag_event ??= (evt: Record<string, unknown>) => {
    const { stage, ...rest } = evt ?? {};
    diagRecord('go', String(stage ?? 'unknown'), rest);
  };
}

export function diagSnapshot() {
  const r = ring();
  return {
    events: r.events.slice(),
    limit: DIAG_EVENT_LIMIT,
    ring_started_ms: r.started,
    dropped_oldest: r.dropped,
    next_index: r.next,
  };
}
