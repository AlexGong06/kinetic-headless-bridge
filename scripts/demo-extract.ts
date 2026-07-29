#!/usr/bin/env node
//
// Watch the extraction happen, in a real browser window.
//
//   npm run demo                                  the happy path, 10 records
//   npm run demo:failure                          a real broken page, visibly
//   SIMULATE_FAILURE=LAYOUT_CHANGED npm run demo   the same mode, no browser
//
// WHY THIS EXISTS
// ---------------
// The service's claim is "a real browser really reads a real page, and the rows
// Kinetic receives are the rows that were on it". Everything else in this repo
// argues that from logs and from a conformance verdict, which is the right kind
// of evidence and the least persuasive kind to watch. This script opens the
// window.
//
// It is not a second implementation of anything. It calls getLicenseSnapshot(),
// the exact function the HTTP handler calls, so what you see is the request path
// and not a demo-shaped imitation of it. The only difference is the environment
// it sets up before importing: headed, slowed down, and holding the page on
// screen for a moment before the context closes.
//
// WHY THE IMPORTS ARE DYNAMIC
// ---------------------------
// portal-extractor.ts reads HEADLESS, SLOW_MO and the timeouts at module load.
// Static imports are hoisted and evaluated before any statement in this file
// runs, so setting process.env at the top and importing normally would set them
// too late -- and would fail silently, producing a headless run that looked
// exactly like a successful demo. Hence the awaited imports below.

import type { LicenseRecord } from "../src/data/licenses.ts";
import type { DiagnosticRecord } from "../src/failure-modes.ts";

/* ------------------------------------------------------------ environment */

/**
 * Demo defaults, applied only where the caller has not already decided.
 *
 * Respecting an existing value is what makes `SLOW_MO=0 npm run demo` and
 * `HEADLESS=true npm run demo` work, and what lets npm run demo:failure point
 * PORTAL_URL at a broken fixture without this file knowing about it.
 */
const DEMO_DEFAULTS: Record<string, string> = {
  HEADLESS: "false",
  // 300ms is the setting where a viewer can follow each step without the run
  // feeling padded. Below ~150 the grid read is a blur; above ~500 it drags.
  SLOW_MO: "300",
  // Long enough to read the page you are being shown. The page is closed the
  // instant extraction returns, so without this the window shows the answer for
  // about four frames.
  DEMO_HOLD_MS: "3000",
  // Extraction is normally memoised for 5s. For a demo that runs once, a cache
  // that could serve the answer without opening a browser defeats the purpose.
  EXTRACT_TTL_MS: "0",
};

for (const [key, value] of Object.entries(DEMO_DEFAULTS)) {
  if (process.env[key] === undefined) process.env[key] = value;
}

/**
 * slowMo and the hold both spend real time inside the extraction deadline --
 * they have to, because that deadline is the only thing guaranteeing the
 * extraction settles at all. So raise it, or a watchable demo would report
 * TIMEOUT and be technically correct.
 */
if (process.env.EXTRACT_TIMEOUT_MS === undefined) {
  const hold = Number(process.env.DEMO_HOLD_MS ?? 0);
  const slow = Number(process.env.SLOW_MO ?? 0);
  process.env.EXTRACT_TIMEOUT_MS = String(hold + slow * 40 + 30_000);
}

const { setPhaseReporter, closeBrowser, PORTAL_URL, describeBrowserMode } = await import(
  "../src/source/portal-extractor.ts"
);
const { getLicenseSnapshot } = await import("../src/source/license-source.ts");
const { ExtractionFailure, recentDiagnostics, simulatedOutcome, statusForMode } = await import(
  "../src/failure-modes.ts"
);

/* -------------------------------------------------------------- narration */

const startedAt = Date.now();

/** Narration goes to stderr; the data goes to stdout. `npm run demo > out.json`. */
function narrate(line: string): void {
  const elapsed = String(Date.now() - startedAt).padStart(5, " ");
  process.stderr.write(`  ${elapsed}ms  ${line}\n`);
}

/**
 * Phases come from the extractor itself rather than being guessed here.
 *
 * The alternative -- printing a plausible sequence of steps around one opaque
 * call -- would be narration that is right most of the time and lying whenever
 * it matters. The hook costs one null check per phase on the request path.
 */
setPhaseReporter((phase, detail) => narrate(`${phase}${detail === undefined ? "" : `  ${detail}`}`));

/**
 * Chromium is a child process. Ctrl-C during a headed demo is likely -- the
 * whole point is that there is a window sitting there to look at -- and without
 * this it leaks a browser every time.
 */
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    narrate(`${signal} -- closing chromium`);
    closeBrowser().finally(() => process.exit(130));
  });
}

/* ------------------------------------------------------------------- main */

process.stderr.write("\nkinetic-headless-bridge :: extraction demo\n");
process.stderr.write(`  browser: ${describeBrowserMode()}\n`);
process.stderr.write(`  portal:  ${PORTAL_URL}\n`);

const simulated = simulatedOutcome();
if (simulated !== null) {
  // Worth saying out loud: the simulation hook short-circuits before Chromium is
  // launched, so this run has no window to watch. Someone who typed
  // SIMULATE_FAILURE expecting to see a browser fail should be told why they
  // are not seeing one, and told what to run instead.
  process.stderr.write(
    `  SIMULATE_FAILURE=${simulated} -- this short-circuits before the browser launches,\n` +
      `  so there is no window in this run. To watch a REAL failure in the browser:\n` +
      `      npm run demo:failure\n`
  );
}
process.stderr.write("\n");

try {
  const snapshot = await getLicenseSnapshot();

  narrate(`extracted ${snapshot.records.length} records  origin=${snapshot.origin}`);

  if (snapshot.origin === "fixture-fallback") {
    // BRIDGE_FALLBACK=on. The records below are real JSON and are not from the
    // page, and a demo that showed them without saying so would be the exact
    // thing this project argues against.
    process.stderr.write(
      `\n  *** BRIDGE_FALLBACK=on: extraction FAILED (${snapshot.mode}) and these records\n` +
        `  *** came from the hardcoded fixture, not the page. correlationId ${snapshot.correlationId}\n` +
        `  *** ${snapshot.error}\n`
    );
  }

  /**
   * The provenance line, in the same shape the server writes into
   * evidence/audit.log -- same field names, same values, so the two are
   * comparable side by side. The HTTP fields (method, path, status) are absent
   * rather than invented: there was no request here, and filling them in with
   * plausible values would make the demo's output indistinguishable from a real
   * audit line while being fiction.
   */
  process.stdout.write(
    JSON.stringify({
      ts: new Date().toISOString(),
      source: "scripts/demo-extract.ts",
      records: snapshot.records.length,
      origin: snapshot.origin,
      sourceMs: snapshot.elapsedMs,
      durationMs: Date.now() - startedAt,
    }) + "\n"
  );

  // The actual data, not a summary. This is what Kinetic's adapter receives, and
  // it should be readable by whoever is watching rather than counted for them.
  const records: LicenseRecord[] = snapshot.records;
  process.stdout.write(JSON.stringify(records, null, 2) + "\n");

  await closeBrowser();
  process.exit(0);
} catch (error) {
  /**
   * The failure path, and it must not print a stack trace.
   *
   * A stack trace answers "where in our code did this surface", which is the
   * wrong question in front of an audience and usually the wrong question in
   * production too. The mode, the correlation ID and the selector answer "what
   * broke and what do I do about it", which is the entire argument of M3.
   */
  if (error instanceof ExtractionFailure) {
    const status = statusForMode(error.mode);
    process.stderr.write(
      `\n  EXTRACTION FAILED -- and loudly, which is the point.\n\n` +
        `    mode           ${error.mode}\n` +
        `    correlationId  ${error.correlationId}\n` +
        `    http status    ${status}  (this is what makes Kinetic raise a BridgeError)\n` +
        `    selector       ${error.selector === "" ? "(n/a for this mode)" : error.selector}\n` +
        `    url            ${error.url}\n` +
        `    elapsed        ${error.elapsedMs}ms\n` +
        `    simulated      ${error.simulated}\n` +
        `    message        ${error.message}\n`
    );

    // And what a second Kinetic bridge model would read back over HTTP, which is
    // the only way any of the above crosses the boundary.
    const record: DiagnosticRecord | undefined = recentDiagnostics(1)[0];
    if (record !== undefined) {
      process.stderr.write(
        `\n  GET /diagnostics would return this record:\n${JSON.stringify(record, null, 2)}\n` +
          `\n  Note kineticMessage: that is the entire sentence a Kinetic operator sees,\n` +
          `  because GenericRestApiHelper.handleFailedRequest discards the response body.\n`
      );
    }

    await closeBrowser();
    process.exit(1);
  }

  // Genuinely unanticipated. Here a stack trace IS the useful artefact, because
  // there is no named mode to print instead.
  process.stderr.write(`\n  UNEXPECTED ERROR (not a classified extraction failure):\n`);
  console.error(error);
  await closeBrowser();
  process.exit(1);
}
