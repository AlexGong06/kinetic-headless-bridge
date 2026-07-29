import { randomUUID } from "node:crypto";

/**
 * M3: the vocabulary of failure, and the place failures are remembered.
 *
 * THE ARGUMENT THIS FILE EXISTS TO MAKE
 * ------------------------------------
 * The automation failure that costs money is not the one that throws. It is the
 * one where every layer reports success and the work quietly did not happen: the
 * scraper's selector stopped matching, the extractor returned zero rows, the
 * bridge answered `200 []`, the Kinetic workflow read "no licences found" and
 * routed the request as a clean negative. Nothing is red. Nobody is paged. The
 * answer is simply wrong, and it stays wrong until a human notices months of
 * decisions that were made on an empty array.
 *
 * M2 had exactly that bug, and its own comments admitted it -- portal-extractor
 * said "an empty grid is indistinguishable from a layout change that broke the
 * selector", and resolved the ambiguity by throwing on both. That is the wrong
 * half to get right: it turns a legitimate empty result into an error (which
 * breaks Kinetic's test_emptyCount) while still not telling anyone *which*
 * condition occurred. M3 resolves it properly, by requiring positive evidence
 * before calling a page empty. See portal-extractor.ts's classification block.
 *
 * THE SIX MODES
 * -------------
 * Named, because "extraction failed" is not an operational sentence. Each one
 * implies a different human action:
 *
 *   SITE_UNREACHABLE  the target did not load at all         -> is the portal up?
 *   LAYOUT_CHANGED    it loaded, our anchors are gone         -> fix the selector
 *   TIMEOUT           it did not finish inside the deadline   -> portal is slow / hung
 *   RATE_LIMITED      the target told us to slow down         -> back off, add delay
 *   CAPTCHA_PRESENT   the target raised a challenge           -> stop; talk to the owner
 *   NO_RESULTS        it loaded, it is genuinely empty        -> nothing. This is fine.
 *
 * NO_RESULTS IS NOT IN THIS FILE'S FAILURE LIST, ON PURPOSE
 * --------------------------------------------------------
 * An empty result set is a correct answer. `GET /licenses?id=none` must return
 * `200 []`; Kinetic's own suite asserts it (test_emptyCount, test_emptyRetrieve,
 * driven by `Empty Value Query: "id=none"` in bridge-config-json.yml). Treating
 * emptiness as an error is the mirror-image mistake to treating breakage as
 * success -- it cries wolf, operators learn to ignore the bridge, and the next
 * real failure gets ignored too. NO_RESULTS appears here only as a *simulatable
 * outcome*, so that "an empty result stays a 200" is a thing the test suite can
 * actually assert rather than a thing the README claims.
 *
 * CAPTCHA_PRESENT IS DETECT-AND-STOP
 * ----------------------------------
 * A challenge is the site's owner saying "not like this". This service detects
 * one, names it, records it, and fails the request. It does not solve, bypass,
 * proxy-rotate, or wait one out. That is a firm project rule, not a TODO -- and
 * it is the one failure mode whose correct remediation is a conversation rather
 * than a code change.
 *
 * WHY UNCLASSIFIED EXISTS AND WHY IT IS NOT A SEVENTH MODE
 * -------------------------------------------------------
 * Chromium can fail to launch. A dependency can throw something nobody
 * anticipated. Forcing those into one of the six would be its own kind of silent
 * failure -- a *confidently mislabelled* one, which sends an operator to fix a
 * selector that was never broken. So there is an explicit "we do not know" bucket
 * that is still loud. Not knowing why is acceptable. Pretending to know is not.
 */

/* ------------------------------------------------------------------ modes */

/**
 * The six. Ordered by how they are detected, not by severity, because
 * portal-extractor.ts checks them in roughly this order and a reader comparing
 * the two lists should not have to re-sort them mentally.
 */
export const FAILURE_MODES = [
  "SITE_UNREACHABLE",
  "RATE_LIMITED",
  "CAPTCHA_PRESENT",
  "LAYOUT_CHANGED",
  "TIMEOUT",
] as const;

export type FailureMode = (typeof FAILURE_MODES)[number];

/** The catch-all. Deliberately not one of the six. See header. */
export type DiagnosticMode = FailureMode | "UNCLASSIFIED";

/**
 * What SIMULATE_FAILURE accepts: the five hard modes plus NO_RESULTS.
 *
 * NO_RESULTS is simulatable precisely because it must NOT behave like the
 * others. `SIMULATE_FAILURE=NO_RESULTS` yielding `200 []` is the assertion that
 * keeps someone from "fixing" emptiness into an error later.
 */
export const SIMULATABLE_OUTCOMES = [...FAILURE_MODES, "NO_RESULTS"] as const;
export type SimulatableOutcome = (typeof SIMULATABLE_OUTCOMES)[number];

export function isSimulatableOutcome(value: string): value is SimulatableOutcome {
  return (SIMULATABLE_OUTCOMES as readonly string[]).includes(value);
}

/* --------------------------------------------------------- HTTP mapping */

/**
 * Mode -> HTTP status.
 *
 * THE CONSTRAINT THAT SHAPES THIS WHOLE FILE
 * ------------------------------------------
 * Kinetic's adapter discards our error body. Verified, not assumed, in
 * reference/.../GenericRestApiHelper.java:87-102 -- handleFailedRequest(int)
 * switches on the *status code alone* and throws a hardcoded string. The body
 * has already been parsed into `output` and is then thrown away unread. So no
 * matter what JSON we write, a Kinetic operator staring at a failed workflow
 * sees one of six fixed sentences, none of which mentions our mode, our
 * selector, our URL or our correlation ID.
 *
 * Three consequences, all of them designed for rather than complained about:
 *
 *   1. The status must still be non-2xx. That is the only bit of information
 *      that survives, and it is the bit that matters most: it makes the
 *      workflow FAIL instead of receiving a healthy-looking empty result. Loud
 *      beats detailed. We get loud for free; detail needs a side channel.
 *
 *   2. The codes below are chosen for honest HTTP semantics and for consumers
 *      that *do* read bodies (curl, a load balancer, our own test suite), not
 *      to smuggle the mode into the number. There is no status code that means
 *      "the page moved", and inventing 4xx trivia to encode one would produce a
 *      private protocol that only this repo understands.
 *
 *   3. Detail therefore crosses the boundary through GET /diagnostics, as
 *      ordinary records a second bridge model can read. See server.ts.
 */
const STATUS_BY_MODE: Record<DiagnosticMode, number> = {
  // The upstream did not answer. We are a gateway and our gateway is down.
  SITE_UNREACHABLE: 502,
  // Pass the throttle signal through unchanged: it is the one upstream status
  // that means something specific to anything sitting in front of us.
  RATE_LIMITED: 429,
  // The upstream answered, with something unusable. 502 is the honest reading of
  // both of these: invalid response from an upstream server.
  CAPTCHA_PRESENT: 502,
  LAYOUT_CHANGED: 502,
  // Deadline exceeded upstream, which is exactly what 504 is for.
  TIMEOUT: 504,
  // Our own dependency broke, not theirs. Not 500: nothing in *this* code is
  // wrong, and 503 is the status an operator's runbook already handles.
  UNCLASSIFIED: 503,
};

export function statusForMode(mode: DiagnosticMode): number {
  return STATUS_BY_MODE[mode];
}

/**
 * What the Kinetic operator will actually read, given a status.
 *
 * Copied verbatim from GenericRestApiHelper.handleFailedRequest so the
 * diagnostics record can show, side by side, "the sentence you saw" and "what
 * actually happened". An operator who reports "it said Unexpected response from
 * server" can grep for that string and land on the real cause. Making the
 * uselessness of the crossing message explicit is more useful than hiding it.
 */
const KINETIC_BRIDGE_ERROR_BY_STATUS: Record<number, string> = {
  400: "400: Bad Reqeust", // [sic] -- their typo, kept so a grep of their source matches
  401: "401: Unauthorized",
  404: "404: Page not found",
  405: "405: Method Not Allowed",
  500: "500 Internal Server Error",
};

export function kineticMessageForStatus(status: number): string {
  return KINETIC_BRIDGE_ERROR_BY_STATUS[status] ?? "Unexpected response from server";
}

/* ------------------------------------------------------- correlation ids */

/**
 * Short, greppable, unique enough.
 *
 * A full UUID is 36 characters of which the first 8 are already ample for
 * joining one request to one log line within a process lifetime, and short IDs
 * get read aloud on calls and pasted into tickets accurately. randomUUID is
 * node:crypto, so this stays zero-dependency.
 */
export function newCorrelationId(): string {
  return `khb-${randomUUID().slice(0, 8)}`;
}

/* -------------------------------------------------------------- the error */

/**
 * A classified extraction failure.
 *
 * Carries everything an operator needs and the bridge boundary cannot pass:
 * which mode, which selector was looked for, which URL, how long it took. The
 * correlation ID is minted here, at the moment of failure, so that the same
 * value appears in the response, in the audit log and in /diagnostics without
 * being threaded through three function signatures by hand.
 */
export class ExtractionFailure extends Error {
  readonly mode: DiagnosticMode;
  readonly correlationId: string;
  readonly url: string;
  readonly elapsedMs: number;
  /** The selector or anchor that was expected and missing. LAYOUT_CHANGED only. */
  readonly selector: string;
  /** True when produced by SIMULATE_FAILURE rather than by a real page. */
  readonly simulated: boolean;

  constructor(init: {
    mode: DiagnosticMode;
    message: string;
    url: string;
    elapsedMs: number;
    selector?: string;
    simulated?: boolean;
    cause?: unknown;
    /**
     * Reuse an existing ID instead of minting one. Used when several requests
     * fail for one already-recorded cause (a circuit-breaker window): the ID then
     * identifies the *cause* rather than the request, which is what makes
     * `/diagnostics?correlationId=...` resolve for every one of them and makes
     * "how many requests did this outage eat?" a grep of the audit log.
     */
    correlationId?: string;
  }) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "ExtractionFailure";
    this.mode = init.mode;
    this.correlationId = init.correlationId ?? newCorrelationId();
    this.url = init.url;
    this.elapsedMs = init.elapsedMs;
    this.selector = init.selector ?? "";
    this.simulated = init.simulated ?? false;
  }
}

/* --------------------------------------------------------- diagnostics ring */

/**
 * How the request was ultimately answered. Recorded because "we failed" and
 * "we failed and then served the fixture anyway" are different events, and the
 * second one is the one that needs disclosing loudest -- a masked failure that
 * is not written down is the original sin this milestone is about.
 */
export type ServedAs = "error" | "fixture-fallback";

/**
 * One failure, flattened.
 *
 * Flat on purpose: this is read over HTTP by a *second Kinetic bridge model*,
 * and a bridge maps field names to columns. Nested objects would force every
 * consumer into JSONPath for no gain. Same reason `id` is an integer and
 * monotonic -- it makes the structure retrievable (`/diagnostics/3`) and
 * sortable by Kinetic's client-side comparator, exactly like /licenses.
 */
export interface DiagnosticRecord {
  /**
   * Monotonic within a process lifetime; newest has the highest id. `0` means
   * the record was logged but not retained in the ring, so /diagnostics/0 does
   * not exist -- see recordFailure's `remember` option.
   */
  id: number;
  /** Joins this record to the response the caller got and to the audit log. */
  correlationId: string;
  ts: string;
  mode: DiagnosticMode;
  /** Our full message -- the detail the bridge boundary threw away. */
  message: string;
  /** Expected-and-missing selector, or "" when the mode has no selector. */
  selector: string;
  url: string;
  elapsedMs: number;
  /** The status we returned, or would have returned had we not fallen back. */
  httpStatus: number;
  /** The sentence Kinetic showed the operator instead of `message`. */
  kineticMessage: string;
  servedAs: ServedAs;
  simulated: boolean;
}

/**
 * Bounded, in memory, lost on restart -- and that is the right trade.
 *
 * Durable storage would mean a database or a log shipper, i.e. a dependency and
 * an ops story, to hold data whose entire purpose is answering "why did the
 * thing that just failed, fail?". That question has a half-life of minutes. The
 * durable copy already exists: every one of these is also written to stderr as
 * a single JSON line, which is what a real deployment's log pipeline collects.
 * This ring is the queryable index over the last few, not the system of record.
 */
const RING_CAPACITY = Math.max(1, Number(process.env.DIAGNOSTICS_CAPACITY ?? 50));

let ring: DiagnosticRecord[] = [];
let nextId = 1;

/** Reset the ring. Tests only; not on any request path. */
export function resetDiagnostics(): void {
  ring = [];
  nextId = 1;
}

/**
 * Record a failure and return the record.
 *
 * Always writes one JSON line to stderr. Two sinks, one call, because a failure
 * that is recorded in only the in-memory ring vanishes on the restart that an
 * operator is quite likely to perform *before* going looking for it.
 *
 * `remember: false` writes the log line but keeps the record out of the ring.
 * Used for repeat failures during a circuit-breaker window: the ring is an index
 * of distinct *causes*, and letting several hundred identical suppressions evict
 * the one record that explains the outage would defeat its purpose. The stderr
 * trail still has every occurrence, which is where per-request accounting
 * belongs.
 */
export function recordFailure(
  failure: ExtractionFailure,
  servedAs: ServedAs,
  options?: { remember?: boolean }
): DiagnosticRecord {
  const remember = options?.remember !== false;
  const httpStatus = statusForMode(failure.mode);
  const record: DiagnosticRecord = {
    // id 0 means "not retained": the id is only meaningful as a handle for
    // GET /diagnostics/<id>, and minting one for a record that never enters the
    // ring would advertise a URL that answers 404. Use the correlationId named
    // in the message instead.
    id: remember ? nextId++ : 0,
    correlationId: failure.correlationId,
    ts: new Date().toISOString(),
    mode: failure.mode,
    // Single-line: this object is written as one JSON line to stderr, and a
    // Playwright message with embedded newlines would split one event across
    // several of them and break every grep anyone writes.
    message: tidyMessage(failure.message),
    selector: failure.selector,
    url: failure.url,
    elapsedMs: failure.elapsedMs,
    httpStatus,
    kineticMessage: kineticMessageForStatus(httpStatus),
    servedAs,
    simulated: failure.simulated,
  };

  if (remember) {
    ring.push(record);
    if (ring.length > RING_CAPACITY) ring.shift();
  }

  process.stderr.write(JSON.stringify({ kind: "extraction-failure", ...record, remember }) + "\n");
  return record;
}

/**
 * Playwright writes ANSI colour codes and a multi-line call log into its error
 * messages. Both are useful on a terminal and actively harmful in a log that
 * promises one JSON object per line.
 */
export function tidyMessage(message: string): string {
  return message
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

/**
 * Recent failures, NEWEST FIRST.
 *
 * The order matters more than it looks. Because the bridge boundary discards our
 * body, a Kinetic operator cannot carry a correlation ID across from the failed
 * workflow -- the only join key they have is "the thing that just broke". So the
 * answer to "why did that fail?" has to be record zero. Oldest-first would make
 * the most useful record the hardest one to address.
 */
export function recentDiagnostics(limit?: number): DiagnosticRecord[] {
  const newestFirst = [...ring].reverse();
  return limit === undefined ? newestFirst : newestFirst.slice(0, Math.max(0, limit));
}

export function diagnosticById(id: number): DiagnosticRecord | undefined {
  return ring.find((record) => record.id === id);
}

/* --------------------------------------------------------------- simulation */

/**
 * SIMULATE_FAILURE -- how any of these gets demonstrated without a broken site.
 *
 * Every mode below is also reachable *for real*, from a real page, and the test
 * suite (scripts/test-failure-modes.ts) exercises it that way: there are fixture
 * pages that have been relaid-out, throttled, challenged and emptied, plus a
 * missing file for SITE_UNREACHABLE and a 1ms deadline for TIMEOUT. This hook is
 * not the test -- it is the demo. It lets someone reading the repo type one
 * command and watch each mode happen, without needing a portal that is currently
 * broken in the right way.
 *
 * Read per-request rather than captured at module load, so an in-process test
 * can flip it between cases without respawning the service. `simulated: true`
 * rides along on every artefact it produces, so nobody can ever mistake a demo
 * failure in the diagnostics log for a real one.
 */
let simulationOverride: SimulatableOutcome | null | undefined;

/** Programmatic override for tests. `null` clears it back to "no simulation". */
export function setSimulatedOutcome(outcome: SimulatableOutcome | null): void {
  simulationOverride = outcome;
}

/** Drop the programmatic override and defer to the environment again. */
export function clearSimulationOverride(): void {
  simulationOverride = undefined;
}

/**
 * The outcome to simulate, or null for "behave normally".
 *
 * An unrecognised SIMULATE_FAILURE value throws rather than being ignored. A
 * typo'd simulation that silently does nothing would leave someone convinced
 * they had demonstrated a failure mode when they had demonstrated a working
 * scrape -- which is, precisely, the class of bug this milestone is about.
 */
export function simulatedOutcome(): SimulatableOutcome | null {
  if (simulationOverride !== undefined) return simulationOverride;

  const raw = process.env.SIMULATE_FAILURE?.trim();
  if (!raw) return null;

  const normalised = raw.toUpperCase().replace(/[- ]/g, "_");
  if (!isSimulatableOutcome(normalised)) {
    throw new Error(
      `SIMULATE_FAILURE=${JSON.stringify(raw)} is not a recognised outcome. ` +
        `Expected one of: ${SIMULATABLE_OUTCOMES.join(", ")}`
    );
  }
  return normalised;
}

/** One-line description for the startup banner, or "" when not simulating. */
export function describeSimulation(): string {
  const outcome = simulatedOutcome();
  if (outcome === null) return "";
  return outcome === "NO_RESULTS"
    ? "SIMULATE_FAILURE=NO_RESULTS -- every request answers 200 [] (this is not a failure)"
    : `SIMULATE_FAILURE=${outcome} -- every request fails with ${statusForMode(outcome)}`;
}
