/**
 * Pure rules of the daily call limit. The day starts at 00:00:00.000 UTC.
 * The time is a parameter (epoch ms), so these functions read no clock.
 */

/** The length of one UTC day in ms. */
export const MS_PER_DAY = 86_400_000;

/** The UTC day of an epoch time in ms, as "YYYY-MM-DD". */
export function utcDayKey(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

/** The time in ms from epochMs to the next 00:00:00.000 UTC. The range is 1 to 86_400_000. */
export function msUntilNextUtcDay(epochMs: number): number {
  return MS_PER_DAY - (epochMs % MS_PER_DAY);
}
