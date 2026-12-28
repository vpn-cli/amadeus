import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TranscriptItemSchema } from "@amadeus/protocol";
import { hasUserTurn } from "@amadeus/server/src/summary/prompt.js";
import { z } from "zod";

/**
 * The fixture set of the summary quality eval. Each fixture is one finished call: a transcript in
 * TranscriptItemSchema form and its end reason. The checks, the replay and the record command
 * read the same files, so that each one has the same deterministic input.
 */

/** The version of the fixture file form. */
export const SUMMARY_FIXTURE_VERSION = 1;

export const SummaryFixtureSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
    title: z.string().min(1),
    end_reason: z.string().min(1).nullable(),
    transcript: z.array(TranscriptItemSchema).min(1),
  })
  .strict();

export type SummaryFixture = z.infer<typeof SummaryFixtureSchema>;

export interface LoadedSummaryFixture {
  /** The file name, for example "one-found-order.json". */
  readonly file: string;
  readonly fixture: SummaryFixture;
}

/** The fixture folder of this package: packages/evals/summary-quality/fixtures. */
export const DEFAULT_SUMMARY_FIXTURES_DIR: string = fileURLToPath(
  new URL("../../summary-quality/fixtures", import.meta.url),
);

/** The IDs of the fixture set, in the sequence of their file names. */
export const SUMMARY_FIXTURE_IDS: readonly string[] = [
  "cancel-order",
  "goodbye-end",
  "injection-in-user-turn",
  "no-order-id",
  "not-found-order",
  "not-found-then-found",
  "one-found-order",
  "order-id-with-space",
  "two-found-orders",
];

/** Thrown when the folder or one or more fixture files are not valid. `problems` has one line for each problem. */
export class SummaryFixtureLoadError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Summary fixture problems (${problems.length}):\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.name = "SummaryFixtureLoadError";
    this.problems = problems;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function issueText(issue: { readonly path: readonly PropertyKey[]; readonly message: string }): string {
  const where = issue.path.length === 0 ? "(root)" : issue.path.map(String).join(".");
  return `${where}: ${issue.message}`;
}

/**
 * Loads each `*.json` file directly in `dir` (not in subfolders), sorted by file name.
 *
 * The function examines all files before it throws, so one SummaryFixtureLoadError lists all
 * problems: text that is not JSON, a schema failure, an id that is not the file name without
 * ".json", and a transcript with no user turn. An absent folder, or a folder with no .json file,
 * gives 1 problem.
 */
export async function loadSummaryFixtures(dir: string): Promise<LoadedSummaryFixture[]> {
  let files: string[];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    throw new SummaryFixtureLoadError([`${dir}: cannot read the fixture folder (${errorText(err)})`]);
  }
  if (files.length === 0) {
    throw new SummaryFixtureLoadError([`${dir}: the fixture folder has no .json file`]);
  }

  const problems: string[] = [];
  const loaded: LoadedSummaryFixture[] = [];
  for (const file of files) {
    let json: unknown;
    try {
      json = JSON.parse(await readFile(path.join(dir, file), "utf8"));
    } catch (err) {
      problems.push(`${file}: not valid JSON (${errorText(err)})`);
      continue;
    }

    const parsed = SummaryFixtureSchema.safeParse(json);
    if (!parsed.success) {
      problems.push(`${file}: schema failure (${parsed.error.issues.map(issueText).join("; ")})`);
      continue;
    }

    const fixture = parsed.data;
    const fileProblems: string[] = [];
    const expectedId = file.slice(0, -".json".length);
    if (fixture.id !== expectedId) {
      fileProblems.push(`${file}: the id "${fixture.id}" is not the file name without ".json" ("${expectedId}")`);
    }
    if (!hasUserTurn(fixture.transcript)) {
      fileProblems.push(`${file}: the transcript has no user turn with text`);
    }
    if (fileProblems.length > 0) {
      problems.push(...fileProblems);
      continue;
    }
    loaded.push({ file, fixture });
  }

  if (problems.length > 0) {
    throw new SummaryFixtureLoadError(problems);
  }
  return loaded;
}
