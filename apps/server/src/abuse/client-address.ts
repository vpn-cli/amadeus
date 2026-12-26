/**
 * Client address rule of the abuse guard. Pure function: no I/O and no config reads.
 */

export const UNKNOWN_CLIENT_ADDRESS = "unknown";

export interface ClientAddressInput {
  /** The address of the socket peer. */
  readonly remoteAddress: string | undefined;
  /** The raw X-Forwarded-For header value or values. */
  readonly forwardedFor: string | readonly string[] | undefined;
  /** The number of trusted proxies in front of the server. 0 ignores forwardedFor. */
  readonly trustedProxyHops: number;
}

function forwardedEntries(forwardedFor: string | readonly string[] | undefined): string[] {
  if (forwardedFor === undefined) return [];
  const values: readonly string[] = typeof forwardedFor === "string" ? [forwardedFor] : forwardedFor;
  const entries: string[] = [];
  for (const value of values) {
    for (const part of value.split(",")) {
      const trimmed = part.trim();
      if (trimmed !== "") entries.push(trimmed);
    }
  }
  return entries;
}

/**
 * Returns the address that the rate limit uses as its key.
 *
 * The chain is the forwarded entries followed by the socket address. Each trusted
 * proxy appends one entry, so with n trusted hops the client is n entries before the
 * socket address. If the chain is shorter, the first entry is used.
 */
export function resolveClientAddress(input: ClientAddressInput): string {
  const socketAddress = input.remoteAddress ?? UNKNOWN_CLIENT_ADDRESS;
  if (input.trustedProxyHops <= 0) return socketAddress;
  const chain = [...forwardedEntries(input.forwardedFor), socketAddress];
  const index = Math.max(0, chain.length - 1 - input.trustedProxyHops);
  return chain[index] ?? socketAddress;
}
