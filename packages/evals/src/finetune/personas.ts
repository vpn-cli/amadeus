import { fileURLToPath } from "node:url";
import type { Persona } from "../caller/persona.js";
import { loadPersonas } from "../caller/persona-loader.js";
import { normalizeForSearch } from "../graders/text.js";
import { type Behavior, BEHAVIORS, isBehavior } from "./record.js";

/**
 * The training personas. They are not in the persona directory of the evals, so an eval run never
 * loads them. The first folder of a file is its behavior.
 */
export const DEFAULT_TRAINING_PERSONAS_DIR = fileURLToPath(new URL("../../finetune/personas", import.meta.url));

export interface TrainingPersona {
  readonly behavior: Behavior;
  readonly file: string;
  readonly persona: Persona;
}

type PersonaTexts = Pick<Persona, "id" | "title" | "goal">;

/**
 * Gives one line for each training persona that has the ID, the title or the goal text of an eval
 * persona. Such a persona puts eval data into the training data.
 */
export function evalPersonaOverlap(training: readonly PersonaTexts[], evals: readonly PersonaTexts[]): readonly string[] {
  const problems: string[] = [];
  for (const persona of training) {
    for (const other of evals) {
      for (const field of ["id", "title", "goal"] as const) {
        if (normalizeForSearch(persona[field]).trim() === normalizeForSearch(other[field]).trim()) {
          problems.push(`Training persona ${persona.id} has the ${field} of eval persona ${other.id}.`);
        }
      }
    }
  }
  return problems;
}

/**
 * Loads the training personas. Throws if a file is not in a behavior folder, or if a persona has
 * the ID, the title or the goal text of an eval persona.
 */
export async function loadTrainingPersonas(dir: string = DEFAULT_TRAINING_PERSONAS_DIR): Promise<readonly TrainingPersona[]> {
  const loaded = await loadPersonas(dir);
  const personas = loaded.map(({ file, persona }): TrainingPersona => {
    const [folder = "", ...rest] = file.split("/");
    if (rest.length !== 1 || !isBehavior(folder)) {
      throw new Error(`Training persona ${file} must be in one folder of these: ${BEHAVIORS.join(", ")}.`);
    }
    return { behavior: folder, file, persona };
  });
  const overlap = evalPersonaOverlap(
    personas.map(({ persona }) => persona),
    (await loadPersonas()).map(({ persona }) => persona),
  );
  if (overlap.length > 0) {
    throw new Error(overlap.join("\n"));
  }
  return personas;
}
