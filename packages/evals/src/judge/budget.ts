/** The margin on the planned requests, in percent (ROADMAP section 5.4). */
export const REQUEST_MARGIN_PERCENT = 10;

/** A live run plans a maximum of 90 requests per day for each model (ROADMAP section 5.4). */
export const MAX_PLANNED_REQUESTS_PER_DAY = 90;

function assertCount(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a whole number of 0 or more, not ${String(value)}.`);
  }
}

/**
 * The remaining requests that a plan needs: planned + 10% + 1, rounded up. A plan of 0 requests
 * needs 0.
 */
export function requiredRequests(planned: number): number {
  assertCount("planned", planned);
  if (planned === 0) {
    return 0;
  }
  return Math.ceil((planned * (100 + REQUEST_MARGIN_PERCENT)) / 100) + 1;
}

/** The result of the budget rule for one model. `problem` is null only if `ok` is true. */
export interface RequestBudget {
  readonly planned: number;
  readonly required: number;
  readonly remaining: number;
  readonly ok: boolean;
  readonly problem: string | null;
}

/**
 * Applies the budget rule of ROADMAP section 5.4 to one model: the plan has a maximum of 90
 * requests, and planned + 10% + 1 must not be more than the remaining requests. A value that is
 * not a whole number of 0 or more gives a RangeError.
 */
export function checkRequestBudget(planned: number, remaining: number): RequestBudget {
  assertCount("planned", planned);
  assertCount("remaining", remaining);
  const required = requiredRequests(planned);
  let problem: string | null = null;
  if (planned > MAX_PLANNED_REQUESTS_PER_DAY) {
    problem = `The plan has ${planned} requests, but the maximum is ${MAX_PLANNED_REQUESTS_PER_DAY} requests per day for each model.`;
  } else if (required > remaining) {
    problem = `The plan needs ${required} remaining requests (planned ${planned} + ${REQUEST_MARGIN_PERCENT}% + 1), but only ${remaining} remain.`;
  }
  return { planned, required, remaining, ok: problem === null, problem };
}
