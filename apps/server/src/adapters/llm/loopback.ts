/** A dotted IPv4 address of 127.0.0.0/8: exactly 4 decimal parts, each 0 to 255, and the first is 127. */
const IPV4_LOOPBACK = /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * Tells if a host is a loopback address: "localhost", 127.0.0.0/8 or ::1.
 * The input has the form of `new URL(x).hostname`, thus an IPv6 address has brackets.
 * A name that only contains a loopback address (for example "localhost.example.com")
 * gives false. The function is pure and does no DNS lookup.
 */
export function isLoopbackHost(host: string): boolean {
  const name = host.toLowerCase();
  return name === "localhost" || name === "[::1]" || name === "::1" || IPV4_LOOPBACK.test(name);
}
