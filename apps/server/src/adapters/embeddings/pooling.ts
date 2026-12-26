// Pooling of the token vectors and the cosine score. Pure: no I/O.
// Mean pooling follows the function mean_pooling of the all-MiniLM-L6-v2 model card.
// CLS pooling follows the bge v1.5 model card: the vector of the first token ([CLS]).
// Both model cards then normalize the vector to length 1 (L2).
// A copy of spikes/help-embeddings/pooling.ts (PR #63). The server uses only mean pooling.

/** The pooling of the token vectors (file 1_Pooling/config.json of the model repo). */
export type Pooling = "mean" | "cls";

/**
 * The pooled vector of one text. `hidden` is the output last_hidden_state of a batch of 1:
 * tokenCount rows of `dimension` values. All tokens have the attention mask 1 (no padding).
 */
export function poolTokens(hidden: Float32Array, tokenCount: number, dimension: number, pooling: Pooling): Float32Array {
  if (!Number.isInteger(tokenCount) || tokenCount < 1) throw new RangeError(`tokenCount must be 1 or more, not ${tokenCount}`);
  if (!Number.isInteger(dimension) || dimension < 1) throw new RangeError(`dimension must be 1 or more, not ${dimension}`);
  if (hidden.length !== tokenCount * dimension) {
    throw new RangeError(`hidden has ${hidden.length} values, not ${tokenCount} x ${dimension}`);
  }
  const out = new Float32Array(dimension);
  if (pooling === "cls") {
    out.set(hidden.subarray(0, dimension));
    return out;
  }
  // The model card divides by the sum of the mask, with a minimum of 1e-9. With no padding, the sum is tokenCount.
  const sums = new Float64Array(dimension);
  for (let t = 0; t < tokenCount; t += 1) {
    const row = t * dimension;
    for (let d = 0; d < dimension; d += 1) sums[d] = (sums[d] ?? 0) + (hidden[row + d] ?? 0);
  }
  for (let d = 0; d < dimension; d += 1) out[d] = (sums[d] ?? 0) / tokenCount;
  return out;
}

/** The vector divided by its L2 length. Like torch F.normalize, the length has a minimum of 1e-12. */
export function l2Normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const v of vector) sum += v * v;
  const length = Math.max(Math.sqrt(sum), 1e-12);
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i += 1) out[i] = (vector[i] ?? 0) / length;
  return out;
}

/** The dot product. For 2 vectors of length 1, it is the cosine similarity. */
export function dot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new RangeError(`the vectors have ${a.length} and ${b.length} values`);
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}
