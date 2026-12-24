import type { UsageSource } from "./types.js";

/**
 * The STT or TTS quantity of one unit: one turn id of STT audio, or one
 * TtsTurn of TTS characters. Pure: no I/O, no timers, no clock.
 *
 * Before the first adapter report, the pipeline counts add up. The first
 * report replaces them, and each later report replaces the value again: the
 * value is the last reported total. After the first report, a pipeline count
 * adds nothing. Each method returns the delta for the turn store.
 */
export class UnitUsage {
  #value = 0;
  #source: UsageSource = "pipeline";

  /** The value that the turn store holds for this unit. */
  get value(): number {
    return this.#value;
  }

  /** "pipeline" before the first report, then "adapter". */
  get source(): UsageSource {
    return this.#source;
  }

  /**
   * Before the first report: adds `count` and returns `count`.
   * After it: adds nothing and returns 0.
   */
  addPipelineCount(count: number): number {
    if (this.#source === "adapter") {
      return 0;
    }
    this.#value += count;
    return count;
  }

  /**
   * Sets the value to `total` and the source to "adapter".
   * Returns `total` minus the value before (the delta can be negative).
   */
  addReport(total: number): number {
    const delta = total - this.#value;
    this.#value = total;
    this.#source = "adapter";
    return delta;
  }
}

/** True only for a finite number of 0 or more. */
export function isUsageQuantity(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
