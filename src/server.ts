import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isAuthorized, credentialsForLogging } from "./auth.ts";
import { getLicenseSnapshot, describeSource, type RecordOrigin } from "./source/license-source.ts";
import { closeBrowser } from "./source/portal-extractor.ts";
import {
  ExtractionFailure,
  recentDiagnostics,
  diagnosticById,
  statusForMode,
  kineticMessageForStatus,
  newCorrelationId,
  tidyMessage,
  simulatedOutcome,
  type DiagnosticMode,
  type DiagnosticRecord,
} from "./failure-modes.ts";
import type { LicenseRecord } from "./data/licenses.ts";

/**
 * The HTTP surface Kinetic's generic REST bridge adapter talks to.
 *
 * The contract below was not read off documentation -- it was observed by
 * running Kinetic's own JUnit suite (GenericRestTest_JSON) against a live
 * endpoint and reading the adapter's trace log. The six request shapes it
 * actually emits:
 *
 *   search(), empty query        ->  GET /licenses?
 *   retrieve() + JSON root       ->  GET /licenses/1?    then $.address
 *   retrieve() + parameter       ->  GET /licenses/1?    from /<%=parameter["Id"]%>
 *   count(), empty result        ->  GET /licenses?id=none
 *   count(), single              ->  GET /licenses/1?
 *   invalid structure            ->  GET /             (must be non-200)
 *
 * Note the trailing `?`: the adapter appends it unconditionally, even when the
 * qualification is empty.
 *
 * Two behaviours are inherited from the adapter and must NOT be reimplemented
 * here (verified in GenericRestAdapter.java):
 *   - retrieve() with >1 match throws on the adapter side (line 174-177)
 *   - ordering is applied client-side by GenericRestComparator
 *
 * The one behaviour this file must actively compensate for: count() calls
 * getResultsArray() then .size() (line 150), i.e. it fetches the FULL result set
 * to count it. Where each fetch is a browser session that makes count-then-search
 * cost two full runs -- which is why license-source.ts memoises.
 *
 * ============================================================================
 * M3: FAILING LOUDLY ACROSS A BOUNDARY THAT DISCARDS DETAIL
 * ============================================================================
 * Two additions, and the second one only makes sense because of a limitation in
 * the first.
 *
 * 1. HARD FAILURES ARE NON-2XX. A classified extraction failure now answers
 *    502/504/429/503 instead of degrading to fixture data and answering 200.
 *    GenericRestApiHelper.executeRequest() checks `responseCode >= 400` and calls
 *    handleFailedRequest(), which throws a BridgeError -- so the Kinetic workflow
 *    fails where an operator can see it, instead of receiving ten stale licences
 *    and treating them as current. See license-source.ts for why that default
 *    was reversed.
 *
 * 2. GET /diagnostics EXISTS BECAUSE THE ERROR PATH CANNOT CARRY DETAIL.
 *    This is the honest workaround, not a nice-to-have.
 *
 *    GenericRestApiHelper.java:87-102 -- handleFailedRequest(int responseCode) --
 *    switches on the status code and throws a hardcoded string. The body was
 *    already parsed a few lines earlier and is then dropped unread. So the mode,
 *    the selector, the URL, the elapsed time and the correlation ID we put in the
 *    error body all evaporate at the boundary; the operator gets "Unexpected
 *    response from server" and nothing else. Patching the adapter is not an
 *    option -- the entire premise of this artifact is that Kinetic's suite runs
 *    against it UNMODIFIED, and a bridge that needs a forked adapter is not a
 *    bridge anyone can deploy.
 *
 *    The way out is to stop trying to push detail through the error path and give
 *    it its own successful one. /diagnostics returns recent failures as ordinary
 *    JSON records in exactly the shape /licenses uses -- flat objects, integer
 *    `id`, retrievable singly -- so a Kinetic administrator can point a SECOND
 *    bridge model at it with no new code:
 *
 *        Structure: "/diagnostics"      Fields: "id,ts,mode,message,correlationId"
 *
 *    and then a workflow's error handler can query it and put the real reason in
 *    front of a human, or in the ticket it opens.
 *
 *    BE CLEAR ABOUT WHAT THIS DOES AND DOES NOT SOLVE. The correlation ID cannot
 *    cross the boundary, so the workflow cannot ask for its own failure by ID.
 *    The join it can make is temporal: "the most recent failure", which is why
 *    recentDiagnostics() returns newest-first and why record zero is the answer
 *    to "why did the thing that just broke, break?". Under concurrent load that
 *    is a heuristic, not a proof. What the correlation ID *does* join reliably is
 *    this service's own artefacts -- the response body, the audit line and the
 *    stderr JSON all carry it -- so once an operator is looking at our logs, the
 *    trail is exact. Claiming end-to-end request correlation through an adapter
 *    that discards response bodies would be a lie, and a checkable one.
 */

const PORT = Number(process.env.PORT ?? 3000);

/**
 * Validate SIMULATE_FAILURE at startup, not per request.
 *
 * simulatedOutcome() throws on an unrecognised value. Calling it once here turns
 * `SIMULATE_FAILURE=LAOUT_CHANGED` into a refusal to start, rather than into a
 * service that answers normally and leaves someone convinced they have just
 * demonstrated a failure mode. A silently ignored typo in the demo harness for
 * "fail loud, never silent" would be an unfortunate irony.
 */
simulatedOutcome();

/** The bridge structure name. Must match `Structure:` in bridge-config-json.yml. */
const STRUCTURE = "/licenses";

/**
 * The second structure. Deliberately a sibling of /licenses rather than a
 * /licenses/_diagnostics child: the adapter builds `origin + structure + query`,
 * so a nested path would collide with SINGLE_PATH below and a diagnostics query
 * would arrive looking like a licence id.
 */
const DIAGNOSTICS_STRUCTURE = "/diagnostics";

/** `/licenses/<id>` and `/diagnostics/<id>`. Neither structure contains regex metacharacters. */
const SINGLE_PATH = new RegExp(`^${STRUCTURE}/([^/]+)$`);
const DIAGNOSTICS_SINGLE_PATH = new RegExp(`^${DIAGNOSTICS_STRUCTURE}/([^/]+)$`);

interface AuditEntry {
  ts: string;
  principal: string | null;
  method: string;
  path: string;
  query: string;
  status: number;
  durationMs: number;
  records: number | null;
  /**
   * Where the records came from: a live browser run, the memoised result of
   * one, or the fixture. Recorded because a demo that claims live extraction
   * has to be able to prove which responses actually were -- and because
   * "everything is green" plus "origin: fixture-fallback" is a very different
   * situation from "everything is green" plus "origin: browser".
   */
  origin?: RecordOrigin;
  /** How long producing the records took, separate from total request time. */
  sourceMs?: number;
  /** Extraction failure message, when one occurred. */
  sourceError?: string;
  /**
   * The named failure mode and the ID that joins this line to the /diagnostics
   * record and the stderr JSON. Present on failures whether or not they were
   * masked -- a masked failure is the one you most want to be able to find later.
   */
  mode?: DiagnosticMode;
  correlationId?: string;
}

/**
 * Structured audit log, one JSON object per line.
 *
 * `principal` is the Basic-auth username the adapter authenticated with. It is
 * NOT the Kinetic end user who triggered the form -- the adapter authenticates
 * as a single configured service account and no end-user identity propagates
 * across the bridge boundary. Claiming per-user attribution here would be a
 * lie to exactly the kind of buyer who checks.
 */
function audit(entry: AuditEntry): void {
  process.stdout.write(JSON.stringify(entry) + "\n");
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Every query parameter is an equality filter on a top-level field, compared as
 * a string. `?id=none` therefore matches nothing and yields `[]`, which is what
 * the harness's "Empty Value Query" depends on. Nested fields (address.city)
 * are deliberately not filterable: the adapter never asks for that, and an
 * unused query language is a maintenance cost with no reader.
 *
 * Shared between /licenses and /diagnostics, which is the payoff of keeping the
 * diagnostics records flat: `?mode=LAYOUT_CHANGED` works for free, so a Kinetic
 * workflow can ask "have there been any layout failures?" without this file
 * growing a second query implementation.
 */
function filterRecords<T extends object>(records: T[], params: URLSearchParams): T[] {
  const entries = [...params.entries()];
  if (entries.length === 0) return records;

  return records.filter((record) =>
    entries.every(([key, value]) => {
      const actual = (record as unknown as Record<string, unknown>)[key];
      // Reject anything non-scalar rather than stringifying an object into
      // "[object Object]" and matching on nonsense.
      if (actual === undefined || actual === null || typeof actual === "object") return false;
      return String(actual) === value;
    })
  );
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const started = Date.now();
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const path = url.pathname;

  const finish = (
    status: number,
    records: number | null,
    body?: unknown,
    extra?: {
      origin?: RecordOrigin;
      sourceMs?: number;
      error?: string;
      mode?: DiagnosticMode;
      correlationId?: string;
    }
  ) => {
    audit({
      ts: new Date().toISOString(),
      principal: status === 401 ? null : credentialsForLogging.user,
      method: req.method ?? "?",
      path,
      query: url.search,
      status,
      durationMs: Date.now() - started,
      records,
      ...(extra?.origin === undefined ? {} : { origin: extra.origin }),
      ...(extra?.sourceMs === undefined ? {} : { sourceMs: extra.sourceMs }),
      ...(extra?.error === undefined ? {} : { sourceError: extra.error }),
      ...(extra?.mode === undefined ? {} : { mode: extra.mode }),
      ...(extra?.correlationId === undefined ? {} : { correlationId: extra.correlationId }),
    });
    if (body !== undefined) {
      // The correlation ID also rides on a header, for the benefit of anything
      // that logs response headers. Kinetic's adapter reads neither headers nor
      // bodies on the error path -- see the note at the top of this file -- but
      // curl, a reverse proxy and our own test suite all do.
      sendJson(
        res,
        status,
        body,
        extra?.correlationId === undefined
          ? undefined
          : { "x-bridge-correlation-id": extra.correlationId }
      );
    } else res.end();
  };

  // The adapter issues GET and nothing else (GenericRestApiHelper uses HttpGet).
  if (req.method !== "GET") {
    res.writeHead(405, { allow: "GET" });
    return finish(405, null);
  }

  if (!isAuthorized(req)) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="kinetic-bridge"' });
    return finish(401, null);
  }

  /* ------------------------------------------------------------ diagnostics */

  // Routed before anything touches the data source, and on purpose: the endpoint
  // whose entire job is explaining why extraction failed must not depend on
  // extraction succeeding. A diagnostics route that ran the browser would be
  // unavailable in exactly the situation it exists for.
  const diagnosticsSingle = DIAGNOSTICS_SINGLE_PATH.exec(path);
  if (path === DIAGNOSTICS_STRUCTURE || diagnosticsSingle) {
    if (diagnosticsSingle) {
      const record = diagnosticById(Number(diagnosticsSingle[1]));
      if (!record) return finish(404, 0, { error: "not found" });
      return finish(200, 1, record);
    }
    // `?limit=` is handled separately from the field filters because it is not a
    // field. Everything else is an equality match, so ?mode=TIMEOUT works.
    const params = new URLSearchParams(url.searchParams);
    const limitRaw = params.get("limit");
    params.delete("limit");
    const limit = limitRaw === null ? undefined : Number(limitRaw);
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 0)) {
      // `?limit=twenty` would otherwise coerce to NaN and slice to an empty
      // array -- a diagnostics endpoint reporting "no failures" because of a typo
      // in the query string, which would be a fairly complete failure of this
      // endpoint's purpose. Refuse instead.
      return finish(400, null, { error: "limit must be a non-negative number", got: limitRaw });
    }
    const matched: DiagnosticRecord[] = filterRecords(recentDiagnostics(limit), params);
    return finish(200, matched.length, matched);
  }

  /* ---------------------------------------------------------------- licences */

  const single = SINGLE_PATH.exec(path);
  const isCollection = path === STRUCTURE;

  // Route before touching the data source. An unknown path must not cost a
  // browser run, and test_invalidStructure hits `/` on every suite run.
  if (!single && !isCollection) {
    return finish(404, 0, { error: "unknown structure" });
  }

  // Handled as a promise chain rather than an async handler so that a rejection
  // can never escape into an unhandledRejection: the socket must always be
  // answered, because the adapter's HTTP client has no timeout and would wait
  // on a dropped connection indefinitely.
  getLicenseSnapshot().then(
    (snapshot) => {
      const provenance = {
        origin: snapshot.origin,
        sourceMs: snapshot.elapsedMs,
        error: snapshot.error,
        mode: snapshot.mode,
        correlationId: snapshot.correlationId,
      };

      // GET /licenses/:id -> a single object. The adapter wraps it into a
      // one-element array, so retrieve() succeeds and count() reports 1.
      if (single) {
        const id = Number(single[1]);
        const record = snapshot.records.find((candidate) => candidate.id === id);
        if (!record) return finish(404, 0, { error: "not found" }, provenance);
        return finish(200, 1, record, provenance);
      }

      // GET /licenses -> an array, optionally filtered. Note that zero matches is
      // a 200 with `[]` and always has been: an empty result is an answer, and
      // test_emptyCount / test_emptyRetrieve assert exactly this. Nothing in the
      // M3 failure work is allowed to reach this line.
      const matched: LicenseRecord[] = filterRecords(snapshot.records, url.searchParams);
      return finish(200, matched.length, matched, provenance);
    },
    (error: unknown) => {
      // The loud path.
      //
      // license-source has already recorded the failure to /diagnostics and to
      // stderr; all that is left is to make the boundary itself fail. The status
      // is the only thing the adapter reads, and non-2xx is the whole point: it
      // turns into a BridgeError, which fails the Kinetic workflow, which puts a
      // human in the loop. The body is written for everyone else.
      const failure =
        error instanceof ExtractionFailure
          ? error
          : // Defensive: license-source labels everything it throws. If something
            // slips past, it still gets an ID and a non-2xx rather than an
            // unhandled rejection and a hung socket.
            null;

      const mode: DiagnosticMode = failure?.mode ?? "UNCLASSIFIED";
      const status = statusForMode(mode);
      const correlationId = failure?.correlationId ?? newCorrelationId();
      const message = tidyMessage(
        failure?.message ?? (error instanceof Error ? error.message : String(error))
      );

      return finish(
        status,
        null,
        {
          error: mode,
          correlationId,
          message,
          // Spelling out where the detail went, in the response nobody at the
          // Kinetic end will read, for the benefit of the human running curl who
          // is trying to work out why their workflow said "Unexpected response
          // from server".
          diagnostics: `${DIAGNOSTICS_STRUCTURE}?correlationId=${correlationId}`,
          kineticWillReport: kineticMessageForStatus(status),
        },
        { mode, correlationId, error: message }
      );
    }
  );
});

server.listen(PORT, () => {
  process.stderr.write(
    `kinetic-headless-bridge listening on http://0.0.0.0:${PORT}\n` +
      `  structure:   ${STRUCTURE}\n` +
      `  diagnostics: ${DIAGNOSTICS_STRUCTURE}\n` +
      `  source:      ${describeSource()}\n` +
      `  from inside a Docker container, reach it at http://host.docker.internal:${PORT}\n`
  );
});

/**
 * Chromium is a child process, not a file handle. Node exiting does not
 * reliably reap it, and scripts/run-conformance.sh stops this service with a
 * plain SIGTERM -- so without this, every conformance run would leak a browser.
 */
let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close();
    closeBrowser().finally(() => process.exit(0));
  });
}
