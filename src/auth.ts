import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/**
 * HTTP Basic auth.
 *
 * Kinetic's generic REST bridge adapter supports Basic and nothing else --
 * see GenericRestApiHelper.getAuthHeader(), which unconditionally sets
 * `Authorization: Basic base64(username:password)` on every request, even
 * when the configured credentials are empty strings.
 *
 * That has two consequences this module is built around:
 *   1. There is no OAuth path to support. Do not add one.
 *   2. The header is ALWAYS present, so an absent header means the caller is
 *      not the adapter.
 */

const EXPECTED_USER = process.env.BRIDGE_USER ?? "kinetic";
const EXPECTED_PASS = process.env.BRIDGE_PASS ?? "bridge-demo";

/** Length-safe, timing-safe string comparison. */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  // timingSafeEqual throws on length mismatch, so compare lengths separately.
  // The length check itself leaks length only, which is not sensitive here.
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function isAuthorized(req: IncomingMessage): boolean {
  const header = req.headers.authorization;
  if (!header?.startsWith("Basic ")) return false;

  const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");

  // Split on the FIRST colon only -- passwords may legitimately contain colons.
  const separator = decoded.indexOf(":");
  if (separator === -1) return false;

  const user = decoded.slice(0, separator);
  const pass = decoded.slice(separator + 1);

  // Evaluate both comparisons unconditionally so a wrong username and a wrong
  // password cost the same amount of time.
  const userOk = safeEqual(user, EXPECTED_USER);
  const passOk = safeEqual(pass, EXPECTED_PASS);
  return userOk && passOk;
}

export const credentialsForLogging = { user: EXPECTED_USER };
