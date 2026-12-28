// The names and the file check of the README screenshots (docs/media/), and the
// run-once helper of the cleanup. The runner e2e/shots.ts writes the files; this
// module only reads them.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { MAX_SHOT_BYTES, readPngSize } from "./png-shrink.js";

/** The 2 viewports of each shot, in the order of the runs (1440 x 900 first). */
export const SHOT_VIEWPORTS = [
  { tag: "1440x900", width: 1440, height: 900 },
  { tag: "390x844", width: 390, height: 844 },
] as const;

/** The 7 page states of the shots, in the order of one call. */
export const SHOT_STATES = [
  "first-screen",
  "call-speaking",
  "call-tool-turn",
  "waterfall",
  "transcript",
  "summary",
  "inspector",
] as const;

export type ShotState = (typeof SHOT_STATES)[number];
export type ShotViewport = (typeof SHOT_VIEWPORTS)[number];

/**
 * Wraps work so that it runs one time only. The first call starts it. Each later
 * call gets the promise of that run, so it waits for its end.
 */
export function runOnce<T>(work: () => Promise<T>): () => Promise<T> {
  let run: Promise<T> | null = null;
  return () => (run ??= work());
}

/** The file name of one shot: `<state>-<tag>.png`. */
export function shotFileName(state: ShotState, viewport: ShotViewport): string {
  return `${state}-${viewport.tag}.png`;
}

/** The 14 file names, state-major: each state at 1440x900, then at 390x844. */
export function expectedShotFiles(): string[] {
  return SHOT_STATES.flatMap((state) => SHOT_VIEWPORTS.map((viewport) => shotFileName(state, viewport)));
}

export interface ShotFileCheck {
  readonly file: string;
  readonly ok: boolean;
  readonly bytes: number;
  readonly reason: string | null;
}

function viewportOfFile(file: string): ShotViewport {
  const viewport = SHOT_VIEWPORTS.find((v) => file.endsWith(`-${v.tag}.png`));
  if (!viewport) {
    throw new Error(`No viewport tag in the file name ${file}`);
  }
  return viewport;
}

async function checkOneFile(dir: string, file: string): Promise<ShotFileCheck> {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(path.join(dir, file)));
  } catch {
    return { file, ok: false, bytes: 0, reason: "missing" };
  }
  const size = bytes.length;
  if (size === 0) {
    return { file, ok: false, bytes: 0, reason: "empty" };
  }
  let png: { width: number; height: number };
  try {
    png = readPngSize(bytes);
  } catch {
    return { file, ok: false, bytes: size, reason: "not a PNG" };
  }
  if (size > MAX_SHOT_BYTES) {
    return { file, ok: false, bytes: size, reason: `larger than ${MAX_SHOT_BYTES} bytes` };
  }
  const viewport = viewportOfFile(file);
  if (png.width !== viewport.width || png.height !== viewport.height) {
    return { file, ok: false, bytes: size, reason: `wrong size ${png.width}x${png.height}` };
  }
  return { file, ok: true, bytes: size, reason: null };
}

/**
 * Checks each expected shot file in dir. One result for each name of
 * expectedShotFiles(), in that order. The first rule that fails gives the reason.
 */
export async function checkShotFiles(dir: string): Promise<ShotFileCheck[]> {
  const results: ShotFileCheck[] = [];
  for (const file of expectedShotFiles()) {
    results.push(await checkOneFile(dir, file));
  }
  return results;
}

/**
 * The result lines of a check. waited maps each file name to the named page
 * state that its shot waited for. A file with no named wait fails.
 */
export function shotCheckLines(
  results: readonly ShotFileCheck[],
  waited: Readonly<Record<string, string>>,
): { readonly pass: boolean; readonly lines: string[] } {
  const lines: string[] = [];
  let pass = true;
  for (const r of results) {
    if (!r.ok) {
      pass = false;
      lines.push(`SHOTS-CHECK FAIL ${r.file}: ${r.reason ?? "unknown"}`);
      continue;
    }
    const wait = Object.prototype.hasOwnProperty.call(waited, r.file) ? waited[r.file] : undefined;
    if (typeof wait !== "string" || wait.trim().length === 0) {
      pass = false;
      lines.push(`SHOTS-CHECK FAIL ${r.file}: no named wait`);
      continue;
    }
    lines.push(`SHOT-OK ${r.file} bytes=${r.bytes} waited=${wait}`);
  }
  if (pass) {
    lines.push(`SHOTS-CHECK PASS files=${results.length}`);
  }
  return { pass, lines };
}
