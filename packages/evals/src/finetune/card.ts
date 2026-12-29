import { type DatasetSplit, DROP_CAUSES, type DropCause, type Selection } from "./build.js";
import { BEHAVIORS, type ModelSource } from "./record.js";
import { STUDENT_PROMPT_VERSION, STUDENT_SYSTEM_PROMPT, systemPromptChars } from "./student-prompt.js";

/** Makes the dataset card: the counts, the dropped dialogs, the sources and the licences. */

interface SourceRow {
  readonly role: "Teacher" | "Caller";
  readonly provider: string;
  readonly model: string;
  readonly licence: string;
  dialogs: number;
  first: string;
  last: string;
}

function sourceRows(sources: readonly ModelSource[]): readonly SourceRow[] {
  const rows = new Map<string, SourceRow>();
  const add = (role: SourceRow["role"], provider: string, model: string, licence: string, date: string): void => {
    const key = [role, provider, model, licence].join("\n");
    const row = rows.get(key);
    if (row === undefined) {
      rows.set(key, { role, provider, model, licence, dialogs: 1, first: date, last: date });
      return;
    }
    row.dialogs += 1;
    row.first = date < row.first ? date : row.first;
    row.last = date > row.last ? date : row.last;
  };
  for (const source of sources) {
    const date = source.date.slice(0, 10);
    add("Teacher", source.teacherProvider, source.teacherModel, source.teacherLicence, date);
    add("Caller", source.callerProvider, source.callerModel, source.callerLicence, date);
  }
  return [...rows.values()].sort((a, b) => b.role.localeCompare(a.role) || a.model.localeCompare(b.model));
}

/** One line of text for a table cell. */
export function cell(text: string): string {
  return text.replace(/\s+/g, " ").replace(/[\\|]/g, "\\$&");
}

export function datasetCard(options: {
  readonly selection: Selection;
  readonly split: DatasetSplit;
  readonly seed: number;
  /** The provider and the model of the judge. `null` if no judge ran. */
  readonly judge: string | null;
}): string {
  const { selection, split } = options;
  const { kept, dropped } = selection;
  const count = (part: DatasetSplit["train"], behavior: string): number =>
    part.filter(({ record }) => record.behavior === behavior).length;
  const personas = (part: DatasetSplit["train"]): number => new Set(part.map(({ record }) => record.personaId)).size;
  const causes = Object.keys(DROP_CAUSES) as DropCause[];

  return `${[
    "# Dataset card",
    "",
    "Synthetic calls to a voice support agent of an online shop. No real caller is in this data.",
    "",
    `- Dialogs: ${kept.length} kept, ${dropped.length} dropped.`,
    `- Train: ${split.train.length} dialogs, ${personas(split.train)} personas.`,
    `- Validation: ${split.validation.length} dialogs, ${personas(split.validation)} personas. No persona is in the two parts.`,
    `- Split seed: ${options.seed}.`,
    `- System prompt: ${STUDENT_PROMPT_VERSION}, ${systemPromptChars(STUDENT_SYSTEM_PROMPT)} characters.`,
    `- LLM judge: ${options.judge ?? "not used"}.`,
    "",
    "## Dialogs for each behavior",
    "",
    "| Behavior | Train | Validation |",
    "| --- | --- | --- |",
    ...BEHAVIORS.map((behavior) => `| ${behavior} | ${count(split.train, behavior)} | ${count(split.validation, behavior)} |`),
    "",
    "## Dropped dialogs",
    "",
    "| Reason | Dialogs |",
    "| --- | --- |",
    ...causes.map((cause) => `| ${DROP_CAUSES[cause]} | ${dropped.filter((dialog) => dialog.cause === cause).length} |`),
    "",
    ...(dropped.length === 0
      ? []
      : [
          "| File | Reason |",
          "| --- | --- |",
          ...dropped.map((dialog) => `| ${cell(dialog.file)} | ${cell(dialog.reason)} |`),
          "",
        ]),
    "## Sources",
    "",
    "| Role | Provider | Model | Licence | Dialogs | First date | Last date |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...sourceRows(kept.map(({ source }) => source)).map(
      (row) =>
        `| ${row.role} | ${row.provider} | ${row.model} | ${row.licence} | ${row.dialogs} | ${row.first} | ${row.last} |`,
    ),
    "",
    "## Licence of each part",
    "",
    "| Part | Origin | Licence |",
    "| --- | --- | --- |",
    "| Replies and tool calls of the agent | Output of the teacher models | The licence of each teacher model in the table above |",
    "| User texts | Output of the caller models | The licence of each caller model in the table above |",
    "| System prompt, tool schemas, tool results, personas | Code and seeded data of the Amadeus project | MIT |",
  ].join("\n")}\n`;
}
