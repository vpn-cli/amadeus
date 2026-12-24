import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePersona, type Persona } from "./persona.js";

/**
 * The persona directory of this package. It is not below the scenario directory, because
 * `loadScenarios` reads each JSON file below that directory.
 */
export const DEFAULT_PERSONAS_DIR = fileURLToPath(new URL("../../personas", import.meta.url));

export interface LoadedPersona {
  /** The path of the file from the root directory, with `/` separators. */
  readonly file: string;
  readonly persona: Persona;
}

/** Thrown when one or more persona files are not valid. `problems` has one line for each problem. */
export class PersonaLoadError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Persona problems (${problems.length}):\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.name = "PersonaLoadError";
    this.problems = problems;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMissingDirectory(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}

async function listJsonFiles(rootDir: string): Promise<string[]> {
  const entries = await readdir(rootDir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => path.relative(rootDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Loads all `*.json` persona files below `rootDir`, in the sequence of their paths.
 * A root directory that does not exist gives an empty list.
 *
 * The function examines all files before it throws, so one `PersonaLoadError` lists all problems:
 * text that is not JSON, a schema issue, a file name that is not `<id>.json`, and a duplicate id.
 */
export async function loadPersonas(rootDir: string = DEFAULT_PERSONAS_DIR): Promise<readonly LoadedPersona[]> {
  let files: string[];
  try {
    files = await listJsonFiles(rootDir);
  } catch (err) {
    if (isMissingDirectory(err)) {
      return [];
    }
    throw new PersonaLoadError([`${rootDir}: cannot read the persona directory (${errorText(err)})`]);
  }

  const problems: string[] = [];
  const loaded: LoadedPersona[] = [];
  const fileById = new Map<string, string>();

  for (const file of files) {
    let json: unknown;
    try {
      json = JSON.parse(await readFile(path.join(rootDir, file), "utf8"));
    } catch (err) {
      problems.push(`${file}: not valid JSON (${errorText(err)})`);
      continue;
    }

    const result = parsePersona(json);
    if (!result.ok) {
      problems.push(...result.issues.map((issue) => `${file}: ${issue}`));
      continue;
    }

    const { persona } = result;
    if (path.posix.basename(file, ".json") !== persona.id) {
      problems.push(`${file}: the file name must be "${persona.id}.json", because the id is "${persona.id}"`);
    }
    const firstFile = fileById.get(persona.id);
    if (firstFile !== undefined) {
      problems.push(`${file}: duplicate id "${persona.id}" (first used in ${firstFile})`);
      continue;
    }
    fileById.set(persona.id, file);
    loaded.push({ file, persona });
  }

  if (problems.length > 0) {
    throw new PersonaLoadError(problems);
  }
  return loaded;
}
