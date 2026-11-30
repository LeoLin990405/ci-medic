// Abort helpers for Goal transactions. R25-01: every signal handed to a C2 store boundary is a
// genuine globalThis.AbortSignal — the frozen C2 Postgres adapter composes it with native
// AbortSignal.any(), which rejects a duck-typed stand-in with ERR_INVALID_ARG_TYPE before the
// stop request ever runs (C2 store-port.md:3, C4-SCH-05, C4-KILL-04).

/** Minimal AbortSignal surface for Goal transactions without DOM lib. */
export interface TxAbortSignal {
  readonly aborted: boolean;
  addEventListener?(type: "abort", listener: () => void): void;
  removeEventListener?(type: "abort", listener: () => void): void;
}

/** Widen store / lock paths that only guarantee optional `aborted`. */
export interface AbortSignalLike {
  readonly aborted?: boolean;
  addEventListener?(type: "abort", listener: () => void): void;
  removeEventListener?(type: "abort", listener: () => void): void;
}

/** Node's native abort globals; the ES2023 lib carries no DOM, so they are reached by cast. */
const NativeAbort = globalThis as unknown as {
  AbortController: new () => { abort(): void; readonly signal: TxAbortSignal };
  AbortSignal: new () => TxAbortSignal;
};

export class TxAbortController {
  private readonly native = new NativeAbort.AbortController();
  readonly signal: TxAbortSignal = this.native.signal;

  abort(): void {
    this.native.abort();
  }
}

export interface CombinedAbort {
  signal: TxAbortSignal | undefined;
  dispose(): void;
}

/** Abort when any input is already aborted or later fires `abort`; call `dispose()` when the operation ends. */
export function combineAbortSignals(...parts: Array<AbortSignalLike | undefined>): CombinedAbort {
  const sources = parts.filter((part): part is AbortSignalLike => part !== undefined);
  if (sources.length === 0) return { signal: undefined, dispose() {} };
  // A lone native signal passes through unchanged: C2 can already compose it.
  if (sources.length === 1 && sources[0]! instanceof NativeAbort.AbortSignal) {
    return { signal: sources[0] as TxAbortSignal, dispose() {} };
  }
  // Legacy duck-typed sources (old test doubles) are bridged onto a native controller so the
  // combined signal is still a genuine AbortSignal; dispose() detaches every forwarded listener.
  const ctrl = new TxAbortController();
  const attached: Array<{ src: AbortSignalLike; listener: () => void }> = [];
  const forward = (): void => {
    ctrl.abort();
  };
  for (const src of sources) {
    if (src.aborted === true) {
      ctrl.abort();
      break;
    }
    if (typeof src.addEventListener === "function") {
      src.addEventListener("abort", forward);
      attached.push({ src, listener: forward });
    }
  }
  return {
    signal: ctrl.signal,
    dispose() {
      for (const { src, listener } of attached) {
        src.removeEventListener?.("abort", listener);
      }
    },
  };
}
