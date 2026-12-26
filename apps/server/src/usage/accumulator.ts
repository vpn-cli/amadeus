import {
  ZERO_USAGE_COUNTERS,
  compareUsageKeys,
  type TurnUsageRow,
  type UsageCounters,
  type UsageDelta,
} from "./types.js";

type MutableUsageRow = { -readonly [K in keyof TurnUsageRow]: TurnUsageRow[K] };

const COUNTER_NAMES = Object.keys(ZERO_USAGE_COUNTERS) as Array<keyof UsageCounters>;

function keyOf(delta: UsageDelta): string {
  // NUL separates the parts: adapter and model names do not contain it.
  return `${delta.turnId}\u0000${delta.stage}\u0000${delta.adapter}\u0000${delta.model}`;
}

function copyRow(row: MutableUsageRow): TurnUsageRow {
  return { ...row };
}

/**
 * Adds usage deltas in memory, one row for each key (turnId, stage, adapter, model).
 * Pure: no I/O, no timers, no clock.
 */
export class UsageAccumulator {
  readonly #rows = new Map<string, MutableUsageRow>();

  /**
   * Adds each counter of the delta to the row of its key. A missing counter counts as 0.
   * A source mark ("adapter") of the delta goes to the row and stays there.
   */
  add(delta: UsageDelta): void {
    const key = keyOf(delta);
    let row = this.#rows.get(key);
    if (row === undefined) {
      row = {
        turnId: delta.turnId,
        stage: delta.stage,
        adapter: delta.adapter,
        model: delta.model,
        ...ZERO_USAGE_COUNTERS,
      };
      this.#rows.set(key, row);
    }
    for (const name of COUNTER_NAMES) {
      row[name] += delta[name] ?? 0;
    }
    // A mark stays: a later delta with no mark does not remove it.
    if (delta.sttSource === "adapter") {
      row.sttSource = "adapter";
    }
    if (delta.ttsSource === "adapter") {
      row.ttsSource = "adapter";
    }
  }

  /** A copy of all rows, sorted with compareUsageKeys. Removes nothing. */
  rows(): TurnUsageRow[] {
    return [...this.#rows.values()].map(copyRow).sort(compareUsageKeys);
  }

  /** The rows of one turn, sorted. Removes them. */
  takeTurn(turnId: number): TurnUsageRow[] {
    const taken: TurnUsageRow[] = [];
    for (const [key, row] of this.#rows) {
      if (row.turnId === turnId) {
        taken.push(copyRow(row));
        this.#rows.delete(key);
      }
    }
    return taken.sort(compareUsageKeys);
  }

  /** All rows, sorted. Removes them. */
  takeAll(): TurnUsageRow[] {
    const taken = this.rows();
    this.#rows.clear();
    return taken;
  }
}
