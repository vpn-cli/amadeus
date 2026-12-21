import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseScenario, type Scenario } from "./scenario.js";

/** The scenario directory of this package. */
export const DEFAULT_SCENARIOS_DIR = fileURLToPath(new URL("../scenarios", import.meta.url));

export interface LoadedScenario {
  /** The path of the file from the root directory, with `/` separators. */
  readonly file: string;
  readonly scenario: Scenario;
}

/** Thrown when one or more scenario files are not valid. `problems` has one line for each problem. */
export class ScenarioLoadError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Scenario problems (${problems.length}):\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.name = "ScenarioLoadError";
    this.problems = problems;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function listJsonFiles(rootDir: string): Promise<string[]> {
  const entries = await readdir(rootDir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => path.relative(rootDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Loads all `*.json` scenario files below `rootDir`, in the sequence of their paths.
 *
 * The function examines all files before it throws, so one `ScenarioLoadError` lists all problems:
 * text that is not JSON, a schema issue, a file name that is not `<id>.json`, and a duplicate id.
 */
export async function loadScenarios(rootDir: string = DEFAULT_SCENARIOS_DIR): Promise<readonly LoadedScenario[]> {
  let files: string[];
  try {
    files = await listJsonFiles(rootDir);
  } catch (err) {
    throw new ScenarioLoadError([`${rootDir}: cannot read the scenario directory (${errorText(err)})`]);
  }

  const problems: string[] = [];
  const loaded: LoadedScenario[] = [];
  const fileById = new Map<string, string>();

  for (const file of files) {
    let json: unknown;
    try {
      json = JSON.parse(await readFile(path.join(rootDir, file), "utf8"));
    } catch (err) {
      problems.push(`${file}: not valid JSON (${errorText(err)})`);
      continue;
    }

    const result = parseScenario(json);
    if (!result.ok) {
      problems.push(...result.issues.map((issue) => `${file}: ${issue}`));
      continue;
    }

    const { scenario } = result;
    if (path.posix.basename(file, ".json") !== scenario.id) {
      problems.push(`${file}: the file name must be "${scenario.id}.json", because the id is "${scenario.id}"`);
    }
    const firstFile = fileById.get(scenario.id);
    if (firstFile !== undefined) {
      problems.push(`${file}: duplicate id "${scenario.id}" (first used in ${firstFile})`);
      continue;
    }
    fileById.set(scenario.id, file);
    loaded.push({ file, scenario });
  }

  if (problems.length > 0) {
    throw new ScenarioLoadError(problems);
  }
  return loaded;
}
