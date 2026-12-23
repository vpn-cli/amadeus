/**
 * Pure measurement helpers for the usage of each turn. No I/O, no timers, no clock.
 */

/**
 * Gives the number of characters that the pipeline sends to TTS for `text`.
 * One character is one Unicode code point, so a surrogate pair counts as 1.
 */
export function countTtsChars(text: string): number {
  return Array.from(text).length;
}
