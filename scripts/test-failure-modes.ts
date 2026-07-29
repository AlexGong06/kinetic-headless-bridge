#!/usr/bin/env node
//
// The failure-mode suite.
//
//   npm test          (or: node scripts/test-failure-modes.ts)
//
// WHY THIS IS NOT PART OF run-conformance.sh
// ------------------------------------------
// That script means exactly one thing -- "Kinetic's contract holds against live
// extraction" -- and it is quotable precisely because it means only that. Fold
// this in and a green verdict starts meaning two things, at which point nobody
// can tell which one broke. Same reasoning as scripts/check-parity.ts.
//
// WHAT IT ASSERTS, AND HOW
// ------------------------
// Each case boots the real service as a child process with a real environment
// and talks to it over real HTTP. No mocks, no imports of internals. The reason
// is that the properties under test are properties of the BOUNDARY -- the status
// code the adapter will see, the body a curl will see, what lands in the audit
// log -- and a unit test of the classifier would pass while the server mapped
// every mode to 200.
//
// Every one of the six modes is reached TWICE:
//
//   * for real, from a page that is genuinely broken in that specific way
//     (fixtures/state-portal/verify-search-*.html, a missing file, a 1ms
//     deadline). This is what proves the detection works.
//   * through SIMULATE_FAILURE. This is what proves the demo hook produces the
//     same observable behaviour as the real thing, so a README that says
//     "SIMULATE_FAILURE=LAYOUT_CHANGED shows you this" is not lying.
//
// Plus the properties that are easy to claim and easy to quietly lose:
//   * NO_RESULTS is a 200 with [], from three different directions
//   * a successful extraction records NOTHING in diagnostics (no false alarms)
//   * the correlation ID in the response body is the one in /diagnostics
//   * /diagnostics works while extraction is broken, which is when it is needed
//   * BRIDGE_FALLBACK=on discloses the masking it performs
//   * a typo'd SIMULATE_FAILURE refuses to start rather than doing nothing

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FAILURE_MODES, statusForMode, type DiagnosticRecord } from "../src/failure-modes.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const SERVER = resolve(REPO, "src/server.ts");
const FIXTURES = resolve(REPO, "fixtures/state-portal");

const fixture = (name: string) => pathToFileURL(resolve(FIXTURES, name)).href;

const USER = "kinetic";
const PASS = "bridge-demo";
const AUTH = `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`;

/* ------------------------------------------------------------- assertions */

let passed = 0;
const failures: string[] = [];

function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed++;
    process.stdout.write(`    ok   ${label}\n`);
    return;
  }
  failures.push(label);
  process.stdout.write(`    FAIL ${label}\n`);
  if (detail !== undefined) {
    process.stdout.write(`         got: ${JSON.stringify(detail)}\n`);
  }
}

function checkEqual(label: string, actual: unknown, expected: unknown): void {
  check(`${label} == ${JSON.stringify(expected)}`, actual === expected, actual);
}

/* ---------------------------------------------------------------- harness */

interface Reply {
  status: number;
  headers: Headers;
  body: any;
}

interface Harness {
  get(path: string, options?: { auth?: boolean }): Promise<Reply>;
  /** Audit lines (stdout) written so far, parsed. */
  audit(): Record<string, unknown>[];
  /** Wait until an audit line satisfies `pred`, or fail. Stdout is a pipe and
   *  the flush is not synchronous with the HTTP response, so polling beats a
   *  bare read that is right 95% of the time and flaky forever after. */
  waitForAudit(pred: (entry: Record<string, unknown>) => boolean): Promise<boolean>;
  stderr(): string;
}

/**
 * A clean environment, deliberately.
 *
 * Every knob this suite exercises is deleted from the inherited environment
 * first. Without that, a developer who happens to have BRIDGE_FALLBACK=on
 * exported in their shell gets a green run of a suite that tested something
 * else -- an ambient-state false pass, which is the same family of bug as
 * everything else in this repo.
 */
function baseEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "BRIDGE_FALLBACK",
    "BRIDGE_SOURCE",
    "SIMULATE_FAILURE",
    "PORTAL_URL",
    "EXTRACT_TIMEOUT_MS",
    "EXTRACT_TTL_MS",
    "EXTRACT_BREAKER_MS",
    "GRID_SETTLE_MS",
    "DIAGNOSTICS_CAPACITY",
  ]) {
    delete env[key];
  }
  env.BRIDGE_USER = USER;
  env.BRIDGE_PASS = PASS;
  // Pages that are neither populated nor self-describing (the relayout fixture,
  // the header-row-only empty grid) match no settle condition, so they wait out
  // this budget on every request. 1.5s keeps the suite brisk without changing
  // any classification -- the budget only bounds how long we wait to be sure.
  env.GRID_SETTLE_MS = "1500";
  return env;
}

/** Thrown when a spawned service loses a port race; retried, never reported. */
class PortCollision extends Error {}

/**
 * Ports, and why they are random.
 *
 * A fixed base (3971, 3972, ...) reuses the same ports on every run, and a run
 * started seconds after the previous one can hit a socket still in TIME_WAIT:
 * the service exits with EADDRINUSE and the case reports a failure that has
 * nothing to do with what it was testing. That is a flaky test, which is a test
 * that teaches people to re-run instead of to read -- and this suite of all
 * suites cannot afford to be ignored. A random base plus a retry on early exit
 * makes the collision both unlikely and recoverable.
 */
let nextPort = 20_000 + Math.floor(Math.random() * 20_000);

async function withServer(
  extraEnv: Record<string, string>,
  body: (h: Harness) => Promise<void>,
  attempt = 1
): Promise<void> {
  const port = nextPort++;
  const child = spawn(process.execPath, [SERVER], {
    env: { ...baseEnv(), PORT: String(port), ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let out = "";
  let err = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => (out += chunk));
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => (err += chunk));

  const parseAudit = () =>
    out
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  const get = async (path: string, options?: { auth?: boolean }): Promise<Reply> => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: options?.auth === false ? {} : { authorization: AUTH },
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* leave as text; a non-JSON body is itself a finding */
    }
    return { status: response.status, headers: response.headers, body: parsed };
  };

  const harness: Harness = {
    get,
    audit: parseAudit,
    stderr: () => err,
    async waitForAudit(pred) {
      for (let attempt = 0; attempt < 50; attempt++) {
        if (parseAudit().some(pred)) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return false;
    },
  };

  try {
    // Readiness is probed on /diagnostics, not /licenses: in most of these cases
    // /licenses is *supposed* to fail, and a readiness check that required it to
    // succeed could not test anything interesting. /diagnostics never touches the
    // data source, which is the whole reason it is routed before it.
    let ready = false;
    for (let poll = 0; poll < 150; poll++) {
      if (child.exitCode !== null) {
        // A port collision is an accident of the harness, not a finding. Retry
        // once on a fresh port; anything else is reported as it happened.
        if (/EADDRINUSE/.test(err) && attempt < 3) {
          throw new PortCollision();
        }
        throw new Error(`service exited early (code ${child.exitCode}):\n${err}`);
      }
      try {
        const probe = await get("/diagnostics");
        if (probe.status === 200) {
          ready = true;
          break;
        }
      } catch {
        /* not listening yet */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!ready) throw new Error(`service never became ready on :${port}\n${err}`);

    await body(harness);
  } catch (error) {
    if (error instanceof PortCollision) {
      return withServer(extraEnv, body, attempt + 1);
    }
    throw error;
  } finally {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 3_000))]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

/* ------------------------------------------------------------------ cases */

type Case = { name: string; run: () => Promise<void> };
const cases: Case[] = [];
const test = (name: string, run: () => Promise<void>) => cases.push({ name, run });

/**
 * The baseline. Worth asserting before any failure case, because every "we
 * detected a failure" result below is only meaningful if the same code path
 * succeeds on a page that is fine.
 */
test("happy path: real portal page extracts 10 records and logs no failures", () =>
  withServer({ PORTAL_URL: fixture("verify-search.html") }, async (h) => {
    const reply = await h.get("/licenses");
    checkEqual("GET /licenses status", reply.status, 200);
    check("returns 10 records", Array.isArray(reply.body) && reply.body.length === 10, reply.body);
    check(
      "record 1 has a nested address",
      Array.isArray(reply.body) &&
        typeof reply.body.find((r: any) => r.id === 1)?.address?.city === "string",
      reply.body?.[0]
    );

    const diagnostics = await h.get("/diagnostics");
    check(
      "a successful extraction records NOTHING in diagnostics",
      Array.isArray(diagnostics.body) && diagnostics.body.length === 0,
      diagnostics.body
    );
    check(
      "audit records origin=browser",
      await h.waitForAudit((e) => e.origin === "browser"),
      h.audit()
    );
  }));

/**
 * NO_RESULTS, three ways, because this is the assertion most likely to be
 * broken by someone tightening up the failure handling later. All three are
 * 200 with []; none of them touch the diagnostics ring.
 */
test("NO_RESULTS via filter: ?id=none is 200 [] (Kinetic's test_emptyCount)", () =>
  withServer({ PORTAL_URL: fixture("verify-search.html") }, async (h) => {
    const reply = await h.get("/licenses?id=none");
    checkEqual("status", reply.status, 200);
    check("body is []", Array.isArray(reply.body) && reply.body.length === 0, reply.body);
  }));

test("NO_RESULTS via structure: grid renders with zero rows -> 200 []", () =>
  withServer({ PORTAL_URL: fixture("verify-search-empty.html") }, async (h) => {
    const reply = await h.get("/licenses");
    checkEqual("status", reply.status, 200);
    check("body is []", Array.isArray(reply.body) && reply.body.length === 0, reply.body);
    const diagnostics = await h.get("/diagnostics");
    check(
      "an empty result is not a failure and is not recorded as one",
      Array.isArray(diagnostics.body) && diagnostics.body.length === 0,
      diagnostics.body
    );
  }));

test("NO_RESULTS via notice text: 'no records were found' -> 200 []", () =>
  withServer({ PORTAL_URL: fixture("verify-search-empty-notice.html") }, async (h) => {
    const reply = await h.get("/licenses");
    checkEqual("status", reply.status, 200);
    check("body is []", Array.isArray(reply.body) && reply.body.length === 0, reply.body);
  }));

/**
 * Assert one real failure mode end to end.
 *
 * Shared because the shape of the claim is identical for all five: a non-2xx
 * with the named mode, a correlation ID on the body and the header, a matching
 * diagnostics record, and an audit line carrying both. Writing that out five
 * times would bury the one line per case that differs.
 */
function realFailureCase(options: {
  label: string;
  mode: (typeof FAILURE_MODES)[number];
  env: Record<string, string>;
  expectSelector?: boolean;
}): void {
  test(`${options.mode}: ${options.label}`, () =>
    withServer(options.env, async (h) => {
      const reply = await h.get("/licenses");
      const expectedStatus = statusForMode(options.mode);

      checkEqual("status", reply.status, expectedStatus);
      checkEqual("body.error names the mode", reply.body?.error, options.mode);
      check(
        "body carries a correlation id",
        typeof reply.body?.correlationId === "string" && reply.body.correlationId.startsWith("khb-"),
        reply.body?.correlationId
      );
      checkEqual(
        "x-bridge-correlation-id header matches the body",
        reply.headers.get("x-bridge-correlation-id"),
        reply.body?.correlationId
      );
      check(
        "body states what Kinetic will report instead",
        typeof reply.body?.kineticWillReport === "string" && reply.body.kineticWillReport.length > 0,
        reply.body?.kineticWillReport
      );

      // The whole point of the diagnostics structure: the detail the bridge
      // boundary discards is retrievable as an ordinary record.
      const diagnostics = await h.get("/diagnostics");
      const records = diagnostics.body as DiagnosticRecord[];
      check("diagnostics returns an array", Array.isArray(records), diagnostics.body);
      const record = Array.isArray(records) ? records[0] : undefined;
      checkEqual("newest diagnostics record has the mode", record?.mode, options.mode);
      checkEqual(
        "newest diagnostics record has the response's correlation id",
        record?.correlationId,
        reply.body?.correlationId
      );
      checkEqual("diagnostics record servedAs", record?.servedAs, "error");
      checkEqual("diagnostics record simulated", record?.simulated, false);
      check(
        "diagnostics record carries a non-empty message (the detail Kinetic loses)",
        typeof record?.message === "string" && record.message.length > 20,
        record?.message
      );
      check(
        "diagnostics record carries the URL and an elapsed time",
        typeof record?.url === "string" &&
          record.url.length > 0 &&
          typeof record?.elapsedMs === "number",
        { url: record?.url, elapsedMs: record?.elapsedMs }
      );
      if (options.expectSelector) {
        check(
          "diagnostics record names the selector that was missing",
          typeof record?.selector === "string" && record.selector.includes("detail.asp?recid="),
          record?.selector
        );
      }

      // Retrievable singly, which is what makes a second bridge model able to
      // do retrieve() as well as search().
      const single = await h.get(`/diagnostics/${record?.id}`);
      checkEqual("GET /diagnostics/<id> status", single.status, 200);
      checkEqual("GET /diagnostics/<id> is the same record", single.body?.correlationId, record?.correlationId);

      // Field equality filtering, shared with /licenses.
      const filtered = await h.get(`/diagnostics?mode=${options.mode}`);
      check(
        `?mode=${options.mode} filters`,
        Array.isArray(filtered.body) &&
          filtered.body.length > 0 &&
          filtered.body.every((r: DiagnosticRecord) => r.mode === options.mode),
        filtered.body
      );
      const missing = await h.get("/diagnostics?mode=NOT_A_MODE");
      check(
        "?mode=NOT_A_MODE is an empty array, not an error",
        missing.status === 200 && Array.isArray(missing.body) && missing.body.length === 0,
        missing
      );

      check(
        "audit line carries the mode and the correlation id",
        await h.waitForAudit(
          (e) => e.mode === options.mode && e.correlationId === reply.body?.correlationId
        ),
        h.audit()
      );
    }));
}

realFailureCase({
  label: "portal URL does not exist",
  mode: "SITE_UNREACHABLE",
  // A file:// path with nothing behind it is the file:// analogue of a refused
  // connection, and it exercises the same Chromium net-error branch.
  env: { PORTAL_URL: fixture("no-such-page.html") },
});

realFailureCase({
  label: "portal redesigned, detail.asp anchors gone",
  mode: "LAYOUT_CHANGED",
  env: { PORTAL_URL: fixture("verify-search-relayout.html") },
  expectSelector: true,
});

realFailureCase({
  label: "portal serves a 'too many requests' interstitial",
  mode: "RATE_LIMITED",
  env: { PORTAL_URL: fixture("verify-search-throttled.html") },
});

realFailureCase({
  label: "portal serves a human-verification challenge",
  mode: "CAPTCHA_PRESENT",
  env: { PORTAL_URL: fixture("verify-search-captcha.html") },
});

realFailureCase({
  label: "extraction cannot finish inside a 1ms deadline",
  mode: "TIMEOUT",
  // 1ms is not a stunt: it is the smallest budget that provably cannot cover a
  // Chromium launch, so the deadline wins the race deterministically rather
  // than depending on how loaded the machine is.
  env: { PORTAL_URL: fixture("verify-search.html"), EXTRACT_TIMEOUT_MS: "1" },
});

/**
 * The simulation hook, for every mode.
 *
 * Asserts it produces the same observable behaviour as the real thing plus one
 * difference: `simulated: true` on the diagnostics record, so a demo failure can
 * never be mistaken for a genuine incident weeks later.
 */
for (const mode of FAILURE_MODES) {
  test(`SIMULATE_FAILURE=${mode} reproduces the mode without a broken site`, () =>
    withServer({ SIMULATE_FAILURE: mode }, async (h) => {
      const reply = await h.get("/licenses");
      checkEqual("status", reply.status, statusForMode(mode));
      checkEqual("body.error", reply.body?.error, mode);
      const diagnostics = await h.get("/diagnostics");
      const record = (diagnostics.body as DiagnosticRecord[])?.[0];
      checkEqual("diagnostics mode", record?.mode, mode);
      checkEqual("diagnostics marks it simulated", record?.simulated, true);
    }));
}

test("SIMULATE_FAILURE=NO_RESULTS answers 200 [] -- emptiness is not a failure", () =>
  withServer({ SIMULATE_FAILURE: "NO_RESULTS" }, async (h) => {
    const reply = await h.get("/licenses");
    checkEqual("status", reply.status, 200);
    check("body is []", Array.isArray(reply.body) && reply.body.length === 0, reply.body);
    const diagnostics = await h.get("/diagnostics");
    check(
      "nothing recorded as a failure",
      Array.isArray(diagnostics.body) && diagnostics.body.length === 0,
      diagnostics.body
    );
  }));

/**
 * The masking path, and its disclosure.
 *
 * BRIDGE_FALLBACK=on is the M2 default and the M3 opt-in. This asserts the thing
 * that makes it defensible: it still answers 200, but it is impossible to be
 * unaware of -- the origin in the audit log, the servedAs on the diagnostics
 * record, and the banner all say so.
 */
test("BRIDGE_FALLBACK=on masks the failure but discloses it three ways", () =>
  withServer(
    { PORTAL_URL: fixture("verify-search-relayout.html"), BRIDGE_FALLBACK: "on" },
    async (h) => {
      const reply = await h.get("/licenses");
      checkEqual("masked response is 200", reply.status, 200);
      check(
        "masked response serves the fixture's 10 records",
        Array.isArray(reply.body) && reply.body.length === 10,
        reply.body?.length
      );

      const record = (await h.get("/diagnostics")).body?.[0] as DiagnosticRecord | undefined;
      checkEqual("the failure is still recorded", record?.mode, "LAYOUT_CHANGED");
      checkEqual("and is marked as masked", record?.servedAs, "fixture-fallback");

      check(
        "audit line says origin=fixture-fallback with the mode and id",
        await h.waitForAudit(
          (e) =>
            e.origin === "fixture-fallback" &&
            e.mode === "LAYOUT_CHANGED" &&
            e.correlationId === record?.correlationId
        ),
        h.audit()
      );
      check(
        "startup banner warns that failures will be masked",
        /BRIDGE_FALLBACK=on/.test(h.stderr()) && /MASKED/.test(h.stderr()),
        h.stderr().slice(0, 400)
      );
    }
  ));

/**
 * /diagnostics is operational data, not public data. It names internal URLs and
 * selectors, so it sits behind the same Basic auth as /licenses -- which is also
 * what lets a second Kinetic bridge model reuse the same credentials.
 */
test("/diagnostics requires the same auth as /licenses", () =>
  withServer({ PORTAL_URL: fixture("verify-search.html") }, async (h) => {
    checkEqual("unauthenticated /diagnostics", (await h.get("/diagnostics", { auth: false })).status, 401);
    checkEqual("unauthenticated /licenses", (await h.get("/licenses", { auth: false })).status, 401);
  }));

/**
 * Kinetic's test_invalidStructure depends on this, and it must keep working
 * alongside the new routes -- /diagnostics adding a second structure is exactly
 * the kind of change that accidentally turns an unknown path into a 200.
 */
test("unknown structures are still 404", () =>
  withServer({ PORTAL_URL: fixture("verify-search.html") }, async (h) => {
    checkEqual("GET /", (await h.get("/")).status, 404);
    checkEqual("GET /diagnostics/99999", (await h.get("/diagnostics/99999")).status, 404);
  }));

/**
 * A typo'd simulation must not silently do nothing.
 *
 * Spawned directly rather than through withServer, because the assertion is that
 * the process refuses to come up at all.
 */
test("an unrecognised SIMULATE_FAILURE refuses to start", async () => {
  const child: ChildProcess = spawn(process.execPath, [SERVER], {
    env: { ...baseEnv(), PORT: String(nextPort++), SIMULATE_FAILURE: "LAOUT_CHANGED" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let err = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => (err += chunk));
  const [code] = (await once(child, "exit")) as [number | null];

  check("exits non-zero", code !== 0, code);
  check(
    "and says which values are valid",
    /SIMULATE_FAILURE/.test(err) && /LAYOUT_CHANGED/.test(err),
    err.slice(0, 400)
  );
});

/* ------------------------------------------------------------------- main */

process.stdout.write("kinetic-headless-bridge :: failure-mode suite\n");
process.stdout.write(`  ${cases.length} cases, each against a freshly started service\n\n`);

for (const [index, testCase] of cases.entries()) {
  process.stdout.write(`[${index + 1}/${cases.length}] ${testCase.name}\n`);
  try {
    await testCase.run();
  } catch (error) {
    // A case that throws is a failure of the case, not of the runner. Keep going:
    // "which of the six modes broke" is far more useful than "the first one".
    failures.push(`${testCase.name} (threw)`);
    process.stdout.write(
      `    FAIL threw: ${error instanceof Error ? error.message : String(error)}\n`
    );
  }
  process.stdout.write("\n");
}

process.stdout.write("=".repeat(60) + "\n");
process.stdout.write(`  assertions passed: ${passed}\n`);
process.stdout.write(`  assertions failed: ${failures.length}\n`);
if (failures.length > 0) {
  for (const failure of failures) process.stdout.write(`    - ${failure}\n`);
}
process.stdout.write(`  RESULT: ${failures.length === 0 ? "GREEN" : "RED"}\n`);
process.stdout.write("=".repeat(60) + "\n");

process.exit(failures.length === 0 ? 0 : 1);
