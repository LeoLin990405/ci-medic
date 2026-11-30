// C2 kill takeover waits for the exact Goal row and only interrupts a
// conflicting advance once its transaction is old enough.

export const TAKEOVER_WAIT_MS = 500;
export const TAKEOVER_MIN_TX_AGE_MS = 1000;
export const TAKEOVER_LOCK_TIMEOUT_MS = 3000;
