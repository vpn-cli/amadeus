function hasJsonForm(value: unknown): boolean {
  return value !== undefined && typeof value !== "function" && typeof value !== "symbol";
}

/**
 * JSON text with the keys of each object in sorted sequence, so two equal values give equal text.
 * The input must be plain JSON data. The rules of `JSON.stringify` apply to a value with no JSON
 * form (for example `undefined`): an object property with such a value is left out, and such an
 * item in an array becomes `null`. At the top level, such a value gives the text `undefined`.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (hasJsonForm(item) ? canonicalJson(item) : "null")).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => hasJsonForm(record[key]))
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}
