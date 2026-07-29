import { licenses as fixtureLicenses, type LicenseRecord } from "../data/licenses.ts";
import {
  extractLicenses,
  describeBrowserMode,
  EXTRACT_TIMEOUT_MS,
  PORTAL_URL,
} from "./portal-extractor.ts";
import {
  ExtractionFailure,
  recordFailure,
  tidyMessage,
  describeSimulation,
  type DiagnosticMode,
} from "../failure-modes.ts";

/**
 * Everything about *when* to run the browser, as opposed to how.
 *
 * portal-extractor.ts knows how to turn a page into records. This file decides
 * whether a given request should pay for that at all, and what to do when it
 * goes wrong. The policies here exist because of specific facts:
 *
 *   1. MEMOISATION, because Kinetic's count() is not a count.
 *      GenericRestAdapter.count() (line 150) calls getResultsArray(request) and
 *      then .size() on the result. It fetches every record in order to learn how
 *      many there are. Against a REST API that is merely wasteful; against a
 *      browser it doubles the cost of every count-then-search pair a Kinetic
 *      form performs. A few seconds of TTL collapses that pair into one run.
 *
 *   2. A CIRCUIT BREAKER, because failure is usually not transient.
 *      If Chromium is missing, every request would otherwise wait out the full
 *      15s deadline before failing -- turning a broken browser into a
 *      broken-*looking* service, and holding a Kinetic worker thread for 15s a
 *      time while it happens. After a failure, subsequent requests fail
 *      immediately for a cooling-off window, then try again.
 *
 *   3. A FALLBACK THAT IS NOW OFF BY DEFAULT. This is the M3 reversal, and it is
 *      the most consequential decision in the milestone. See below.
 *
 * ============================================================================
 * WHY THE FIXTURE FALLBACK IS NO LONGER THE DEFAULT
 * ============================================================================
 * M2 shipped with BRIDGE_FALLBACK=on. When a browser run failed, the service
 * quietly served the hardcoded array in ../data/licenses.ts and answered 200.
 * The reasoning was stated honestly at the time: "The demo losing its
 * live-extraction story is bad; the demo going down in front of an audience is
 * worse."
 *
 * That reasoning optimises for the demo and against the buyer. Consider what it
 * actually does in a deployment. The portal changes its markup. Extraction
 * breaks. This service answers 200 with ten contractor licences that were
 * accurate the day someone typed them into a TypeScript file. The Kinetic
 * workflow validates a licence, finds it ACTIVE, and approves a permit. Every
 * layer reports success. The audit log says `origin: fixture-fallback`, which is
 * an honest record that nobody is reading, because nothing failed.
 *
 * That is the exact failure this milestone exists to argue against, and it was
 * sitting in the default configuration. Stale data served confidently is worse
 * than no data served loudly, because a workflow can handle an error and cannot
 * handle a plausible lie.
 *
 * So: BRIDGE_FALLBACK now defaults to OFF. A failed extraction produces a
 * non-2xx, the Kinetic adapter raises a BridgeError, and the workflow fails
 * where a human will see it.
 *
 * The knob still exists, because there is one legitimate use for it -- a
 * rehearsed demo on a laptop with no Chromium, where availability genuinely does
 * matter more than provenance and everyone in the room knows it. When it is on,
 * the masking is disclosed three ways rather than one: `origin: fixture-fallback`
 * in the audit log, `servedAs: "fixture-fallback"` on the diagnostics record, and
 * a line on the startup banner saying the service is configured to mask
 * failures. Opt-in, and noisy about it.
 *
 * ============================================================================
 * WHERE THE DETAIL GOES
 * ============================================================================
 * Every failure -- masked or not -- is handed to recordFailure() before this
 * file does anything else with it. That is the only place in the codebase that
 * knows how to persist a failure, and it does two things at once: appends to the
 * in-memory ring that GET /diagnostics serves, and writes one JSON line to
 * stderr for whatever collects logs in a real deployment. Doing both from one
 * call is deliberate; a failure recorded in only one of the two places is a
 * failure someone will fail to find.
 */

/** Where a given response's records actually came from. */
export type RecordOrigin =
  /** Freshly extracted from the portal by Chromium. */
  | "browser"
  /** Extracted from the portal within the TTL; replayed without a browser run. */
  | "browser-cache"
  /** Hardcoded fixture, because BRIDGE_SOURCE=fixture was requested. */
  | "fixture"
  /** Hardcoded fixture, because extraction failed and masking was enabled. */
  | "fixture-fallback";

export interface Snapshot {
  records: LicenseRecord[];
  origin: RecordOrigin;
  /** Wall-clock cost of producing this snapshot, browser time included. */
  elapsedMs: number;
  /**
   * Populated only when a browser run failed AND masking was enabled, i.e. when
   * this snapshot is a lie the caller is entitled to know about. The server
   * copies all three into the audit line.
   */
  error?: string;
  mode?: DiagnosticMode;
  correlationId?: string;
}

/** "browser" (default) drives Chromium; "fixture" never touches Playwright. */
const MODE = process.env.BRIDGE_SOURCE ?? "browser";

/**
 * How long an extraction is reused. Short on purpose: long enough to absorb
 * count()+search() and the adapter's repeated calls within one form render,
 * short enough that "the page changed" shows up in seconds rather than minutes.
 */
const TTL_MS = Number(process.env.EXTRACT_TTL_MS ?? 5_000);

/** Cooling-off window after a failed extraction before Chromium is retried. */
const BREAKER_MS = Number(process.env.EXTRACT_BREAKER_MS ?? 30_000);

/**
 * BRIDGE_FALLBACK=on re-enables masking failures with fixture data.
 *
 * Defaults to off. Note the polarity: this used to be `!== "off"`, i.e. anything
 * unset meant "mask failures". Reading the default off an env var is how the
 * unsafe behaviour became the normal one.
 */
const FALLBACK_ENABLED = (process.env.BRIDGE_FALLBACK ?? "off") === "on";

/* ---------------------------------------------------------------- state */

interface CacheEntry {
  /** The in-flight or settled extraction. Stored as a promise, see below. */
  promise: Promise<LicenseRecord[]>;
  /** When the extraction *started*; TTL is measured from here. */
  startedAt: number;
}

let cache: CacheEntry | null = null;
let breakerOpenUntil = 0;
/**
 * The failure that opened the breaker.
 *
 * Kept so that requests rejected *by the breaker* can name the real cause rather
 * than reporting "circuit breaker open", which tells an operator only that this
 * service has a circuit breaker.
 */
let breakerCause: ExtractionFailure | null = null;

/**
 * Reset all memoised state. Exists for tests and for the shutdown path; it is
 * not part of the request flow.
 */
export function resetSourceState(): void {
  cache = null;
  breakerOpenUntil = 0;
  breakerCause = null;
}

/* ---------------------------------------------------------------- fetch */

function fixtureSnapshot(
  origin: RecordOrigin,
  startedAt: number,
  masked?: ExtractionFailure
): Snapshot {
  return {
    // Copy, so a caller that sorts or mutates the array in place cannot corrupt
    // the module-level fixture for every request that follows.
    records: fixtureLicenses.map((record) => ({ ...record, address: { ...record.address } })),
    origin,
    elapsedMs: Date.now() - startedAt,
    ...(masked === undefined
      ? {}
      : {
          error: tidyMessage(masked.message),
          mode: masked.mode,
          correlationId: masked.correlationId,
        }),
  };
}

/**
 * Give any thrown thing a named mode.
 *
 * portal-extractor already classifies everything it can recognise. What reaches
 * here unclassified is a genuine unknown -- Chromium refusing to launch is the
 * common one -- and it gets the UNCLASSIFIED label rather than being squeezed
 * into whichever of the six looks closest. See failure-modes.ts.
 */
function asExtractionFailure(error: unknown, startedAt: number): ExtractionFailure {
  if (error instanceof ExtractionFailure) return error;
  return new ExtractionFailure({
    mode: "UNCLASSIFIED",
    message: tidyMessage(error instanceof Error ? error.message : String(error)),
    url: PORTAL_URL,
    elapsedMs: Date.now() - startedAt,
    cause: error,
  });
}

/**
 * Produce the current record set.
 *
 * The cache stores the *promise*, not the resolved records. That is what makes
 * this safe under concurrency: two requests arriving 10ms apart share a single
 * browser run instead of launching two contexts against the same page. Storing
 * resolved values instead would leave a window where the second request sees an
 * empty cache and starts redundant work.
 *
 * An empty result set is cached like any other. It is a result, not a miss --
 * see the NO_RESULTS discussion in failure-modes.ts.
 */
export async function getLicenseSnapshot(): Promise<Snapshot> {
  const startedAt = Date.now();

  if (MODE === "fixture") {
    return fixtureSnapshot("fixture", startedAt);
  }

  if (Date.now() < breakerOpenUntil) {
    // Re-raise the cause, not the mechanism. "Circuit breaker open" tells an
    // operator only that this service has a circuit breaker; the mode and message
    // that opened it tell them what to do.
    //
    // The correlation ID is the CAUSE's, deliberately reused rather than minted
    // fresh. It means every request eaten by this outage carries one ID, so the
    // /diagnostics?correlationId=... link in each error body resolves to the
    // record that explains it, and counting the blast radius is a grep of the
    // audit log rather than a join.
    const cause = breakerCause;
    const replay = new ExtractionFailure({
      mode: cause?.mode ?? "UNCLASSIFIED",
      message:
        `browser suppressed by circuit breaker for a further ` +
        `${breakerOpenUntil - Date.now()}ms following ` +
        `${cause?.mode ?? "a failure"}: ` +
        `${cause === null ? "cause not recorded" : tidyMessage(cause.message)}`,
      url: PORTAL_URL,
      elapsedMs: Date.now() - startedAt,
      selector: cause?.selector,
      simulated: cause?.simulated,
      correlationId: cause?.correlationId,
    });

    // Logged, but NOT added to the diagnostics ring: the cause is already in
    // there under this same ID. A 30-second breaker window can absorb hundreds of
    // requests, and remembering each one would evict the record that actually
    // explains the outage. The stderr line keeps the per-request trail.
    recordFailure(replay, FALLBACK_ENABLED ? "fixture-fallback" : "error", { remember: false });

    if (!FALLBACK_ENABLED) throw replay;
    return fixtureSnapshot("fixture-fallback", startedAt, replay);
  }

  const fresh = cache !== null && startedAt - cache.startedAt < TTL_MS;
  if (!fresh) {
    const entry: CacheEntry = { startedAt, promise: extractLicenses(EXTRACT_TIMEOUT_MS) };
    cache = entry;
    // A rejected extraction must not be served to the next 5 seconds of
    // traffic, so drop it from the cache as soon as it fails. Comparing
    // identity first prevents a slow failure from evicting a newer, good entry.
    entry.promise.catch(() => {
      if (cache === entry) cache = null;
    });
  }

  const entry = cache as CacheEntry;
  try {
    const records = await entry.promise;
    return {
      records,
      origin: fresh ? "browser-cache" : "browser",
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    const failure = asExtractionFailure(error, startedAt);
    breakerOpenUntil = Date.now() + BREAKER_MS;
    breakerCause = failure;

    recordFailure(failure, FALLBACK_ENABLED ? "fixture-fallback" : "error");

    if (!FALLBACK_ENABLED) throw failure;
    return fixtureSnapshot("fixture-fallback", startedAt, failure);
  }
}

/** One-line description of the configured source, for the startup banner. */
export function describeSource(): string {
  const simulation = describeSimulation();
  const suffix = simulation === "" ? "" : `\n  SIMULATION: ${simulation}`;

  if (MODE === "fixture") {
    return "fixture (hardcoded array; Playwright not used)" + suffix;
  }

  return (
    `browser -> ${PORTAL_URL}` +
    ` (${describeBrowserMode()}, timeout ${EXTRACT_TIMEOUT_MS}ms, ttl ${TTL_MS}ms)` +
    (FALLBACK_ENABLED
      ? // Deliberately shouty. Someone running with masking enabled should not be
        // able to claim afterwards that they did not know.
        "\n  WARNING: BRIDGE_FALLBACK=on -- extraction failures will be MASKED with" +
        " fixture data and answered 200. Failures are still recorded at /diagnostics."
      : "") +
    suffix
  );
}
