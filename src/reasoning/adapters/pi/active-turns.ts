// Process-wide active turn_id lock shared between pi and scripted runtimes (C5-RT-02b, R3-03).

const ACTIVE_TURN_IDS = new Set<string>();

export function claimActiveTurnId(turnId: string): boolean {
  if (ACTIVE_TURN_IDS.has(turnId)) {
    return false;
  }
  ACTIVE_TURN_IDS.add(turnId);
  return true;
}

export function releaseActiveTurnId(turnId: string): void {
  ACTIVE_TURN_IDS.delete(turnId);
}
