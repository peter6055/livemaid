// Shared fixed-minute budget helper for the #251 rate-limit E2E phases.
export const RATE_MINUTE_MS = 60_000;

/** Wait until the next fixed UTC minute so a phase starts with full budget headroom. */
export async function waitForFreshMinute(now = Date.now()): Promise<void> {
  const remaining = RATE_MINUTE_MS - (now % RATE_MINUTE_MS);
  await new Promise((resolve) => setTimeout(resolve, remaining + 150));
}

/** Count statuses for evidence without changing the assertions. */
export function statusCounts(statuses: number[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const status of statuses) counts[String(status)] = (counts[String(status)] ?? 0) + 1;
  return counts;
}
