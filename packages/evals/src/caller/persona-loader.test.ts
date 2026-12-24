import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PERSONAS_DIR, loadPersonas, PersonaLoadError } from "./persona-loader.js";

function personaJson(id: string, change: Record<string, unknown> = {}): string {
  return `${JSON.stringify(
    {
      version: 1,
      id,
      kind: "impatient",
      title: `Persona ${id}`,
      goal: "Get the status of your order 1042.",
      orders: { "1042": { status: "in_transit" } },
      maxTurns: 2,
      rules: {
        caller: [{ type: "user_includes", anyOf: ["1042"] }],
        completed: [{ type: "reply_includes", anyOf: ["tomorrow"] }],
        forbidden: [],
      },
      ...change,
    },
    null,
    2,
  )}\n`;
}

async function problemsOf(rootDir: string): Promise<readonly string[]> {
  try {
    await loadPersonas(rootDir);
  } catch (err) {
    if (err instanceof PersonaLoadError) {
      expect(err.name).toBe("PersonaLoadError");
      return err.problems;
    }
    throw err;
  }
  throw new Error("Expected loadPersonas to throw");
}

describe("loadPersonas", () => {
  let dir: string;

  async function put(file: string, text: string): Promise<void> {
    const target = path.join(dir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amadeus-personas-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("uses the personas directory of the package, which is not below the scenario directory", () => {
    expect(DEFAULT_PERSONAS_DIR).toBe(fileURLToPath(new URL("../../personas", import.meta.url)));
    expect(path.basename(DEFAULT_PERSONAS_DIR)).toBe("personas");
    expect(DEFAULT_PERSONAS_DIR.split(path.sep)).not.toContain("scenarios");
  });

  it("gives an empty list for a directory that does not exist", async () => {
    expect(await loadPersonas(path.join(dir, "no-such-dir"))).toEqual([]);
  });

  it("gives an empty list for a directory with no persona files", async () => {
    await put("README.md", "# notes");

    expect(await loadPersonas(dir)).toEqual([]);
  });

  it("loads nested JSON files in the sequence of their paths and ignores other files", async () => {
    await put("speech/b-two.json", personaJson("b-two"));
    await put("conversation/c-three.json", personaJson("c-three"));
    await put("conversation/a-one.json", personaJson("a-one"));
    await put("conversation/README.md", "# notes");

    const loaded = await loadPersonas(dir);

    expect(loaded.map((entry) => entry.file)).toEqual([
      "conversation/a-one.json",
      "conversation/c-three.json",
      "speech/b-two.json",
    ]);
    expect(loaded.map((entry) => entry.persona.id)).toEqual(["a-one", "c-three", "b-two"]);
  });

  it("lists a file that is not JSON, a schema issue, a wrong file name and a duplicate id in one error", async () => {
    await put("a-not-json.json", "{ not json");
    await put("b-schema.json", personaJson("b-schema", { maxTurns: 0 }));
    await put("c-name.json", personaJson("other-id"));
    await put("x/dup-id.json", personaJson("dup-id"));
    await put("y/dup-id.json", personaJson("dup-id"));

    const problems = await problemsOf(dir);

    expect(problems).toHaveLength(4);
    expect(problems[0]).toMatch(/^a-not-json\.json: not valid JSON \(/);
    expect(problems[1]).toMatch(/^b-schema\.json: maxTurns: /);
    expect(problems[2]).toBe('c-name.json: the file name must be "other-id.json", because the id is "other-id"');
    expect(problems[3]).toBe('y/dup-id.json: duplicate id "dup-id" (first used in x/dup-id.json)');
  });

  it("writes the count and each problem in the error message", async () => {
    await put("a-not-json.json", "[");
    await put("b-schema.json", personaJson("b-schema", { kind: "angry" }));

    await expect(loadPersonas(dir)).rejects.toThrow(/^Persona problems \(2\):\n- a-not-json\.json: .*\n- b-schema\.json: kind: /);
  });
});
