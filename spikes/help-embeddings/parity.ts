// The comparison of the TypeScript tokenizer with reference/tokens-reference.json. Pure: no I/O.
// The file comes from the Hugging Face tokenizers library (script `reference`).

export interface TokenReference {
  readonly version: 1;
  readonly tokenizers: string;
  readonly models: readonly {
    readonly id: string;
    readonly tokenizerSha256: string;
    readonly ids: Readonly<Record<string, readonly number[]>>;
  }[];
}

/** The texts of one tokenizer, by key. The keys are passage:<article id>, query:<query id> and instruction:<query id>. */
export type TextsByKey = ReadonlyMap<string, string>;

export interface ParityResult {
  readonly compared: number;
  /** The keys whose ids are not equal, and the keys that are only in the texts. */
  readonly problems: readonly string[];
  /** The largest token count of the reference texts, with [CLS] and [SEP]. */
  readonly longest: number;
}

/** Compares the ids of the encode function with the reference ids of the tokenizer file with this SHA-256. */
export function compareTokens(
  reference: TokenReference,
  tokenizerSha256: string,
  texts: TextsByKey,
  encode: (text: string) => readonly number[],
): ParityResult {
  const entry = reference.models.find((m) => m.tokenizerSha256 === tokenizerSha256);
  if (entry === undefined) {
    return { compared: 0, problems: [`the reference has no tokenizer file with the SHA-256 ${tokenizerSha256}`], longest: 0 };
  }
  const problems: string[] = [];
  let compared = 0;
  let longest = 0;
  for (const [key, text] of texts) {
    const expected = entry.ids[key];
    if (expected === undefined) {
      problems.push(`${key}: not in the reference`);
      continue;
    }
    const actual = encode(text);
    compared += 1;
    longest = Math.max(longest, expected.length);
    if (actual.length !== expected.length || actual.some((id, i) => id !== expected[i])) {
      problems.push(`${key}: ids differ (got ${actual.length} ids, the reference has ${expected.length})`);
    }
  }
  return { compared, problems, longest };
}
