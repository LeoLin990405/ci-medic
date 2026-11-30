// Shared AbortSignal racing helper for application-layer port calls.
// R6-02 (A1-#2): Accepts lazy thunks `() => Promise<T>` so aborted signals never invoke ports,
// and always attaches a silent `.catch(() => {})` on any created promise so late rejections
// after abort never escape as unhandledRejection.

import { addAbortListener } from "node:events";
import { ReasoningAbortError } from "../ports/ports.js";

export async function raceAbort<T>(
  work: Promise<T> | (() => Promise<T>),
  signal: AbortSignal,
): Promise<T> {
  if (typeof work !== "function") {
    work.catch(() => {});
  }
  if (signal.aborted) {
    throw new ReasoningAbortError();
  }
  const promise = typeof work === "function" ? Promise.resolve(work()) : work;
  promise.catch(() => {});
  if (signal.aborted) {
    throw new ReasoningAbortError();
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new ReasoningAbortError());
    };
    // R54-01 (A1 #1 + A2 #1): addAbortListener survives an earlier external
    // stopImmediatePropagation listener so a caller kill always ends the wait.
    const subscription = addAbortListener(signal, onAbort);
    promise.then(
      (value) => {
        subscription[Symbol.dispose]();
        if (signal.aborted) {
          reject(new ReasoningAbortError());
        } else {
          resolve(value);
        }
      },
      (err: unknown) => {
        subscription[Symbol.dispose]();
        if (signal.aborted) {
          reject(new ReasoningAbortError());
        } else {
          reject(err);
        }
      },
    );
  });
}
