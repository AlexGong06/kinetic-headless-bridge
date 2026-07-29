import { pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Response as PageResponse } from "playwright";
import type { LicenseRecord } from "../data/licenses.ts";
import {
  ExtractionFailure,
  simulatedOutcome,
  type DiagnosticMode,
  type SimulatableOutcome,
} from "../failure-modes.ts";

/**
 * The actual data source. A headless Chromium reads a server-rendered licensing
 * portal and the DOM becomes the bridge's result set.
 *
 * The thing being demonstrated is narrow and worth stating plainly: a web page
 * with no API can back a Kinetic bridge. Nothing above this file changed when
 * that landed -- the HTTP contract Kinetic's generic REST adapter speaks is
 * byte-for-byte what M1 served. Only the provenance of the bytes changed.
 *
 * WHERE THE PAGE COMES FROM
 * -------------------------
 * fixtures/state-portal/verify-search.html, loaded over file://. It is never
 * fetched from the internet. Pointing this at a real licensing board would put
 * the demo in violation of essentially every such site's terms of use, and a
 * demo that only works while someone else's server cooperates is not a demo.
 * The fixture is written to be adversarial in the ways real portals are --
 * table layout, a decoy criteria table, spacer rows, a mashed-together address
 * cell, the primary key hidden in a query string -- so the extraction below is
 * doing the same work it would against production markup.
 *
 * WHY A BROWSER AND NOT AN HTML PARSER
 * ------------------------------------
 * For this fixture, a parser would do. For the class of portal it stands in
 * for, it would not: these systems gate results behind session cookies, POSTed
 * ViewState blobs, and JS that rewrites the grid after load. A browser is the
 * general answer, and the cost of the general answer -- process lifetime,
 * timeouts, memoisation -- is exactly what this file is mostly about.
 *
 * OPERATIONAL CONSTRAINTS IMPOSED BY THE CALLER
 * --------------------------------------------
 * Kinetic's adapter builds its client with HttpClients.createDefault()
 * (GenericRestApiHelper.java:48) and sets no RequestConfig. Apache HttpClient's
 * default socket and connect timeouts are both *infinite*. If this service
 * hangs, the calling Kinetic thread hangs with it, forever, and in a real
 * deployment that thread belongs to a task engine worker pool. So extraction is
 * wrapped in a hard deadline here rather than being left to Playwright's
 * per-operation timeouts, which do not bound the whole run.
 *
 * ============================================================================
 * WHAT M3 CHANGED HERE, AND WHY IT IS THE POINT OF THE MILESTONE
 * ============================================================================
 * M2 ended this file with a comment admitting a real defect:
 *
 *     "An empty grid is indistinguishable from a layout change that broke the
 *      selector, and silently returning [] would show Kinetic a healthy bridge
 *      with no records. Fail instead, and let the fallback decide."
 *
 * The diagnosis was right and the fix was wrong in both directions. It threw on
 * a legitimately empty page -- which is a correct answer, and which Kinetic's
 * own suite asserts must be `200 []` -- and when it threw, it threw one
 * undifferentiated Error that told an operator nothing about which of half a
 * dozen very different situations they were in.
 *
 * The two conditions are only indistinguishable if you look for a single piece
 * of evidence (are there rows?). They are perfectly distinguishable if you
 * require POSITIVE EVIDENCE OF EMPTINESS: a results region that rendered
 * correctly and contains nothing, or an explicit "no records found" message.
 * Absence of rows plus absence of that evidence is not emptiness -- it is a page
 * we no longer understand, and the honest name for that is LAYOUT_CHANGED.
 *
 * That asymmetry is deliberate and it is the safe direction. To call a page
 * empty we demand proof; to call it broken we demand nothing. A page that is
 * genuinely empty but whose empty-state markup we fail to recognise gets
 * reported as LAYOUT_CHANGED -- a false alarm, which costs an engineer ten
 * minutes. The opposite error costs a business a month of decisions made on an
 * empty array. When the two error directions have wildly different costs, the
 * classifier should not be balanced.
 *
 * Everything the classifier decides is decided HERE, in typed Node, not inside
 * page.evaluate(). The in-page probe walks the DOM and returns facts; the rules
 * that could be wrong live where they can be read and tested.
 */

const HERE = dirname(fileURLToPath(import.meta.url));

/** file:// URL of the portal page. Overridable so the fixture can be swapped. */
export const PORTAL_URL =
  process.env.PORTAL_URL ??
  pathToFileURL(resolve(HERE, "../../fixtures/state-portal/verify-search.html")).href;

/** Hard ceiling on one extraction, browser launch included. See note above. */
export const EXTRACT_TIMEOUT_MS = Number(process.env.EXTRACT_TIMEOUT_MS ?? 15_000);

/**
 * How long to wait for the results region to settle, as opposed to how long the
 * whole extraction may take.
 *
 * This exists because of a misclassification bug that is easy to write and hard
 * to notice. M2 waited for the row anchor with the *full* 15s deadline; against
 * a genuinely empty page the anchor never appears, so the wait burned the entire
 * budget and the run died as a TIMEOUT. An empty result would have been reported
 * as "the portal is slow" -- a plausible-looking, entirely wrong diagnosis that
 * would send someone tuning timeouts for a page that answered in 40ms.
 *
 * A separate, shorter budget for "has the page finished telling us what it is?"
 * means an empty or challenged page is classified in a fraction of a second and
 * TIMEOUT keeps meaning only what it says.
 */
export const GRID_SETTLE_MS = Number(process.env.GRID_SETTLE_MS ?? 5_000);

/* ------------------------------------------------------- watching it happen */

/**
 * HEADLESS / SLOW_MO / DEMO_HOLD_MS -- the affordances that let a human watch.
 *
 * The claim this project makes is "a real browser really reads a real page". A
 * claim like that is worth more when someone can see it, and a headless-only
 * service can only ever be believed on the strength of its logs. So the window
 * is openable.
 *
 * All three default to the invisible, zero-cost setting. That is not timidity --
 * scripts/run-conformance.sh runs unattended and a visible Chromium there would
 * be slower, would need a display server, and would fail in CI. The demo path
 * turns them on explicitly (scripts/demo-extract.ts), which keeps "watchable" a
 * property of the demo rather than a property of the service.
 *
 * DEMO_HOLD_MS pauses with the page still open after the grid has been read,
 * because the context is closed the instant extraction finishes and the window
 * would otherwise show the answer for about four frames. Note that the hold is
 * inside the extraction deadline -- it has to be, since the deadline is what
 * guarantees this function settles -- so anything using it must raise
 * EXTRACT_TIMEOUT_MS to cover it. The demo script does.
 */
export const HEADLESS = !["false", "0", "no"].includes(
  (process.env.HEADLESS ?? "true").trim().toLowerCase()
);

/** Playwright's slowMo, in ms. Slows every operation so a human can follow it. */
export const SLOW_MO_MS = Number(process.env.SLOW_MO ?? 0);

/** Pause with the page still on screen after the grid is read. Demo only. */
export const DEMO_HOLD_MS = Number(process.env.DEMO_HOLD_MS ?? 0);

/**
 * Optional narration hook.
 *
 * scripts/demo-extract.ts sets this so it can say "navigating to..." at the
 * moment navigation actually starts, rather than printing a plausible-looking
 * script of events around a single opaque call. Guessing the narration would be
 * a small lie of exactly the kind this repo argues against, and a callback is
 * cheaper than the argument for why it would have been fine.
 *
 * Nothing on the request path sets it; when it is null the calls below cost one
 * comparison each.
 */
export type ExtractionPhase =
  | "launching-browser"
  | "navigating"
  | "waiting-for-grid"
  | "reading-dom"
  | "holding"
  | "parsing";

let phaseReporter: ((phase: ExtractionPhase, detail?: string) => void) | null = null;

export function setPhaseReporter(
  reporter: ((phase: ExtractionPhase, detail?: string) => void) | null
): void {
  phaseReporter = reporter;
}

function reportPhase(phase: ExtractionPhase, detail?: string): void {
  phaseReporter?.(phase, detail);
}

/** One-line description of how the browser will be launched, for banners. */
export function describeBrowserMode(): string {
  return (
    `${HEADLESS ? "headless" : "HEADED (visible window)"}` +
    (SLOW_MO_MS > 0 ? `, slowMo ${SLOW_MO_MS}ms` : "") +
    (DEMO_HOLD_MS > 0 ? `, holding page ${DEMO_HOLD_MS}ms after read` : "")
  );
}

/**
 * The one stable anchor for a data row.
 *
 * Exported because it is what LAYOUT_CHANGED reports as its `selector`, and a
 * failure that says "expected X, did not find it" is actionable in a way that
 * "extraction failed" never is. The grid's .rowA/.rowB classes are zebra
 * striping, the column header lives in the same table, spacer rows are
 * interleaved and a totals row sits at the bottom; "the row is the one that
 * links to a detail page" is the only rule that survives a designer touching
 * the stylesheet.
 */
export const ROW_ANCHOR_SELECTOR = 'a[href*="detail.asp?recid="]';

/**
 * Text signatures, as regex source strings.
 *
 * Kept in Node and passed into the page as an argument rather than duplicated
 * inside two page callbacks. Both the "has the page settled?" predicate and the
 * probe need the same patterns, and two copies of a regex is two copies that
 * drift.
 *
 * These are matched against textContent, not innerText: a challenge interstitial
 * frequently ships its message in markup that is hidden or not yet laid out, and
 * innerText would miss it. Noisier, and the right kind of noisy -- a missed
 * challenge is a request we should never have made.
 */
const MARKERS = {
  /**
   * Positive evidence of a legitimately empty result. Note how specific these
   * are: "no records" phrasings, not merely the absence of something.
   */
  empty:
    "no records (were )?found|no matching (records|results)|" +
    "your search (returned|produced|found) no|" +
    "0 records (found|returned|matched)|no results (were )?returned|" +
    "returned no (records|results|matches)",
  /**
   * A challenge. Detected so it can be reported and the request abandoned --
   * never so it can be answered. See failure-modes.ts.
   */
  challenge:
    "are you (a )?human|verify (that )?you are (a )?human|i'?m not a robot|" +
    "unusual traffic|automated traffic|security check|complete the (captcha|challenge)|" +
    "enable javascript and cookies to continue|checking your browser",
  /** The target asking us to stop. */
  throttled:
    "too many requests|rate limit|request limit|requests per (minute|hour|second)|" +
    "slow down|exceeded the (maximum )?number of (requests|searches|queries)|" +
    "temporarily (blocked|blacklisted)|try again in a (few|couple)",
} as const;

/**
 * DOM signatures of a challenge widget, in addition to the text above.
 *
 * Structural checks catch the case where the challenge text is inside a
 * cross-origin iframe and therefore invisible to our textContent scan.
 */
const CHALLENGE_SELECTORS = [
  '[class*="captcha" i]',
  '[id*="captcha" i]',
  'iframe[src*="recaptcha" i]',
  'iframe[src*="hcaptcha" i]',
  'iframe[src*="turnstile" i]',
  'iframe[title*="challenge" i]',
  "#challenge-form",
  "#cf-challenge-running",
  'form[action*="captcha" i]',
  'input[name*="captcha" i]',
  'img[src*="captcha" i]',
].join(",");

/**
 * Column headings that identify the results grid, matched exactly (after
 * normalising case and punctuation) against individual cells of one row.
 *
 * This answers "did the results table render at all?" without depending on
 * .rsltGrid. A class name is a presentational detail a redesign changes freely;
 * a column heading is a business term that survives one, because it is what the
 * page is *for*.
 *
 * THE THRESHOLD IS THREE CELLS IN A SINGLE ROW, AND THAT IS NOT ARBITRARY.
 * The fixture's decoy criteria table -- the "Search Criteria Submitted"
 * echo-back that every portal of this vintage has -- contains a row whose cells
 * read "Business Name:", "(not specified)", "Status:", "-- ALL --". A substring
 * search over the whole table would score that as a results grid on the words
 * "license", "business name", "status" and even "classification" (hiding inside
 * "Contractor (all classifications)"), find zero rows in it, and conclude the
 * search legitimately returned nothing.
 *
 * That is worth dwelling on, because it is the failure this milestone is about,
 * reintroduced by a sloppy heuristic. A too-eager region detector manufactures
 * positive evidence of emptiness out of a decoy table, and every LAYOUT_CHANGED
 * silently becomes a 200 with `[]`. Demanding three *exact* column names in one
 * row rules the decoy out: it has at most two, and no row of label/value pairs
 * is going to accumulate three.
 *
 * This is still a weaker anchor than ROW_ANCHOR_SELECTOR, and that is
 * acknowledged rather than hidden: rename three columns and we lose the ability
 * to tell empty from broken, at which point we report LAYOUT_CHANGED. Losing it
 * in the failing-loud direction is the property that matters.
 */
const RESULTS_COLUMN_NAMES = [
  "license no",
  "license number",
  "business name",
  "classification",
  "status",
  "address of record",
  "issued",
  "expires",
];
const RESULTS_COLUMN_MATCHES_REQUIRED = 3;

/* ---------------------------------------------------------------- browser */

/**
 * One Chromium for the life of the process, one fresh context per request.
 *
 * Launching per request costs 300-800ms of process spawn before any work
 * happens, and Kinetic's count() implementation (GenericRestAdapter.java:150)
 * fetches the entire result set just to call .size() on it -- so a count-then-
 * search pair would pay that twice. A context, by contrast, is cheap and is
 * still a clean isolation boundary: separate cookie jar, storage and cache, so
 * one request cannot observe or poison another's session. That is the same
 * trade-off a real scraping service makes.
 *
 * The launch is memoised as a *promise*, not as a resolved Browser, so two
 * concurrent first-requests share one launch instead of racing two.
 */
let browserPromise: Promise<Browser> | null = null;

async function getBrowser(): Promise<Browser> {
  const existing = browserPromise;
  if (existing) {
    const browser = await existing;
    // A crashed Chromium leaves a Browser object that rejects every call.
    // Detect it here and relaunch rather than failing every future request.
    if (browser.isConnected()) return browser;
    browserPromise = null;
  }

  // Imported dynamically, and only here, so that BRIDGE_SOURCE=fixture runs on
  // a machine with no Playwright installed at all. A missing browser must not
  // be able to stop the process from starting.
  reportPhase("launching-browser", describeBrowserMode());
  browserPromise = (async () => {
    const { chromium } = await import("playwright");
    return chromium.launch({
      // Headless unless HEADLESS=false. See the note above on why the default
      // must not move: run-conformance.sh is unattended.
      headless: HEADLESS,
      slowMo: SLOW_MO_MS,
      // Harmless on a developer laptop, required if this ever runs in a
      // container: no /dev/shm sizing assumptions, no user namespace needed.
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
  })();

  try {
    return await browserPromise;
  } catch (error) {
    browserPromise = null; // never memoise a failed launch
    throw error;
  }
}

/** Close the shared browser. Called from the process shutdown path. */
export async function closeBrowser(): Promise<void> {
  const pending = browserPromise;
  browserPromise = null;
  if (!pending) return;
  await pending.then((b) => b.close()).catch(() => {});
}

/* ---------------------------------------------------------------- probing */

/**
 * What the page hands back: strings, exactly as printed, plus the raw href.
 *
 * Parsing deliberately does NOT happen inside page.evaluate(). That callback is
 * serialised and run in Chromium, so it has to be plain JavaScript -- no types,
 * no imports, no shared helpers, and no stack trace worth reading when it
 * throws. Keeping it to "walk the DOM, return strings" means every rule that
 * could be wrong (date format, address layout, id location) lives in Node where
 * it is typed and testable.
 */
interface RawRow {
  href: string;
  licenseNumber: string;
  name: string;
  classification: string;
  status: string;
  addressLines: string[];
  issued: string;
  expires: string;
}

/**
 * Rows, plus the evidence needed to classify zero rows.
 *
 * The flags are facts about the document, not conclusions. "There is a table
 * whose headings look like the results grid" is a fact; "therefore the result is
 * legitimately empty" is a rule, and the rule lives in Node.
 */
interface PageProbe {
  rows: RawRow[];
  /** A results region was found by column heading, independent of row count. */
  resultsRegionFound: boolean;
  /** Rows counted inside that region -- 0 alongside a found region is real emptiness. */
  regionRowCount: number;
  challengeDetected: boolean;
  throttleDetected: boolean;
  emptyMarkerFound: boolean;
  title: string;
  /** First 240 chars of visible text. Goes into the diagnostic message. */
  textExcerpt: string;
}

async function probe(
  context: BrowserContext,
  markers: typeof MARKERS,
  fail: FailFn
): Promise<{
  probe: PageProbe;
  httpStatus: number | null;
}> {
  const page = await context.newPage();

  // Playwright throws on navigation failure; the caller classifies the message.
  reportPhase("navigating", PORTAL_URL);
  let response: PageResponse | null;
  try {
    response = await page.goto(PORTAL_URL, { waitUntil: "domcontentloaded" });
  } catch (error) {
    throw classifyNavigationError(error, fail);
  }

  // file:// yields no response object; there is simply no HTTP status to have.
  const httpStatus = response === null ? null : response.status();

  // Wait on the data, not on the document. A results grid that renders after
  // load is the normal case for this kind of portal; waiting for 'load' would
  // pass and then scrape an empty table.
  //
  // The race is what stops a non-data page from costing the full settle budget:
  // whichever arrives first -- a data row, or a page that has declared itself
  // empty/challenged/throttled -- ends the wait. Both branches swallow their
  // own timeout, because "nothing appeared" is not an error here. It is an
  // input to the classifier below, and the classifier can say far more about it
  // than a bare Playwright timeout can.
  const settleBudget = Math.max(1, Math.min(GRID_SETTLE_MS, EXTRACT_TIMEOUT_MS));
  reportPhase("waiting-for-grid", `${settleBudget}ms budget`);
  await Promise.race([
    page
      .waitForSelector(ROW_ANCHOR_SELECTOR, { state: "attached", timeout: settleBudget })
      .catch(() => null),
    page
      .waitForFunction(
        (patterns) => {
          const text = document.body ? document.body.textContent || "" : "";
          return (
            new RegExp(patterns.empty, "i").test(text) ||
            new RegExp(patterns.challenge, "i").test(text) ||
            new RegExp(patterns.throttled, "i").test(text)
          );
        },
        markers,
        { timeout: settleBudget }
      )
      .catch(() => null),
  ]);

  reportPhase("reading-dom", ROW_ANCHOR_SELECTOR);
  const result = (await page.evaluate(
    ({ patterns, rowAnchor, challengeSelectors, columnNames, matchesRequired }) => {
      // ---- runs inside Chromium. Plain JS only. ----

      const clean = (value) =>
        // &nbsp; is U+00A0. \s does match it, but writing the escape rather than
        // pasting the character keeps this line reviewable -- a literal NBSP in
        // source is invisible and gets "fixed" by the next editor that touches it.
        String(value == null ? "" : value)
          .replace(/\u00a0/g, " ")
          .replace(/\s+/g, " ")
          .trim();

      const bodyText = clean(document.body ? document.body.textContent : "");

      const readRow = (tr) => {
        const cells = Array.from(tr.querySelectorAll("td"));
        // 7 columns: licence, name, classification, status, address, issued,
        // expires. Anything shorter is not a data row; skip rather than guess.
        if (cells.length < 7) return null;

        // The address cell is one <td> holding "street<br>City, ST ZIP". Split on
        // the <br> and let each half be decoded as HTML, so entities like &#146;
        // come back as characters instead of literals.
        const addressLines = cells[4].innerHTML
          .split(/<br\s*\/?>/i)
          .map((chunk) => {
            const holder = document.createElement("div");
            holder.innerHTML = chunk;
            return clean(holder.textContent);
          })
          .filter((line) => line.length > 0);

        const anchor = tr.querySelector(rowAnchor);
        return {
          // getAttribute, not .href: the page is loaded over file://, so .href
          // would resolve to an absolute file path and bury the query string.
          href: anchor ? anchor.getAttribute("href") || "" : "",
          licenseNumber: clean(cells[0].textContent),
          name: clean(cells[1].textContent),
          classification: clean(cells[2].textContent),
          status: clean(cells[3].textContent),
          addressLines: addressLines,
          issued: clean(cells[5].textContent),
          expires: clean(cells[6].textContent),
        };
      };

      const rows = [];
      const seenRows = new Set();
      for (const anchor of Array.from(document.querySelectorAll(rowAnchor))) {
        const tr = anchor.closest("tr");
        if (!tr || seenRows.has(tr)) continue;
        seenRows.add(tr);
        const row = readRow(tr);
        if (row) rows.push(row);
      }

      // Find the results grid by what its columns are CALLED, not by class, and
      // by requiring several of those names to be exact cell contents of ONE row.
      // The threshold is what keeps the decoy criteria table out; see
      // RESULTS_COLUMN_NAMES in Node for why that matters more than it looks.
      const normaliseHeading = (value) =>
        clean(value)
          .toLowerCase()
          .replace(/[^a-z0-9 ]/g, "")
          .trim();

      let resultsRegionFound = false;
      let regionRowCount = 0;
      for (const table of Array.from(document.querySelectorAll("table"))) {
        const rowsOfTable = Array.from(table.querySelectorAll("tr"));
        const hasHeaderRow = rowsOfTable.some((tr) => {
          const named = Array.from(tr.querySelectorAll("th, td")).filter(
            (cell) => columnNames.indexOf(normaliseHeading(cell.textContent)) !== -1
          );
          return named.length >= matchesRequired;
        });
        if (!hasHeaderRow) continue;

        resultsRegionFound = true;
        regionRowCount = rowsOfTable.filter((tr) => tr.querySelector(rowAnchor) !== null).length;
        break;
      }

      return {
        rows: rows,
        resultsRegionFound: resultsRegionFound,
        regionRowCount: regionRowCount,
        challengeDetected:
          new RegExp(patterns.challenge, "i").test(bodyText) ||
          document.querySelector(challengeSelectors) !== null,
        throttleDetected: new RegExp(patterns.throttled, "i").test(bodyText),
        emptyMarkerFound: new RegExp(patterns.empty, "i").test(bodyText),
        title: clean(document.title),
        textExcerpt: bodyText.slice(0, 240),
      };
    },
    {
      patterns: markers,
      rowAnchor: ROW_ANCHOR_SELECTOR,
      challengeSelectors: CHALLENGE_SELECTORS,
      columnNames: RESULTS_COLUMN_NAMES,
      matchesRequired: RESULTS_COLUMN_MATCHES_REQUIRED,
    }
  )) as PageProbe;

  // The page is still on screen at this point and about to be closed. Anyone
  // watching a headed run gets to actually look at it. No-op by default.
  if (DEMO_HOLD_MS > 0) {
    reportPhase("holding", `${DEMO_HOLD_MS}ms`);
    await page.waitForTimeout(DEMO_HOLD_MS);
  }

  return { probe: result, httpStatus };
}

/* ------------------------------------------------------------ classifying */

/**
 * Builds ExtractionFailures that know how long the run had been going.
 *
 * Passed down as an argument rather than read from module state, because two
 * extractions can legitimately be in flight at once (scripts/check-parity.ts
 * runs one outside the server's memoisation) and a shared "when did the current
 * run start" variable would report one run's elapsed time on the other's
 * failure. A wrong number in a diagnostic is worse than no number: it is the
 * kind of detail an operator trusts.
 */
type FailFn = (
  mode: DiagnosticMode,
  message: string,
  extras?: { selector?: string; cause?: unknown }
) => ExtractionFailure;

function makeFail(startedAt: number): FailFn {
  return (mode, message, extras) =>
    new ExtractionFailure({
      mode,
      message,
      url: PORTAL_URL,
      elapsedMs: Date.now() - startedAt,
      selector: extras?.selector,
      cause: extras?.cause,
    });
}

/**
 * Turn a Playwright navigation error into a named mode.
 *
 * Playwright reports "the site is not there" and "the site is slow" through the
 * same throw, distinguished only by message text, so this is string matching --
 * which is fragile, and is therefore written as a *closed* list with an explicit
 * fallthrough. An unrecognised navigation error is re-thrown unchanged and ends
 * up as UNCLASSIFIED rather than being pattern-matched into whichever of the six
 * is closest. See failure-modes.ts on why guessing is worse than admitting.
 */
function classifyNavigationError(error: unknown, fail: FailFn): unknown {
  const message = error instanceof Error ? error.message : String(error);

  // Playwright's own deadline. Named TimeoutError; the message check is a
  // belt-and-braces for versions that wrap it.
  if (
    (error instanceof Error && error.name === "TimeoutError") ||
    /Timeout \d+ms exceeded|exceeded while waiting/i.test(message)
  ) {
    return fail("TIMEOUT", `navigation to the portal timed out: ${message}`);
  }

  // Chromium's net stack. ERR_FILE_NOT_FOUND is in here because file:// is how
  // this demo's "portal" is served, and a missing file is the file:// analogue
  // of a refused connection.
  if (
    /net::ERR_(NAME_NOT_RESOLVED|CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_TIMED_OUT|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|EMPTY_RESPONSE|SSL_PROTOCOL_ERROR|CERT_[A-Z_]+|FILE_NOT_FOUND|ABORTED)/.test(
      message
    ) ||
    /ERR_FILE_NOT_FOUND|Cannot navigate to invalid URL/i.test(message)
  ) {
    return fail("SITE_UNREACHABLE", `portal did not load: ${message}`);
  }

  return error;
}

/**
 * The classifier. Zero rows in, a named mode out -- or NO_RESULTS, which is not
 * a failure and is signalled by returning rather than throwing.
 *
 * Order is load-bearing and each step earns its position:
 *
 *   1. CHALLENGE first, before anything else about the page is believed. A
 *      challenge interstitial replaces the whole document, so it also looks like
 *      "no rows" and can look like "no results region" -- and of the possible
 *      misreadings, sending an engineer to fix a selector when the real answer
 *      is "the site is asking us to stop" is the most expensive one. It wastes
 *      their afternoon and it keeps us hitting a site that has objected.
 *
 *   2. THROTTLING second, for the same reason at lower stakes: a "too many
 *      requests" page is not a broken layout and the remediation (back off) has
 *      nothing to do with selectors.
 *
 *   3. HTTP status third. A 404 is deliberately NOT SITE_UNREACHABLE: the site
 *      answered perfectly well and told us that path does not exist, which is
 *      remediated by updating our URL, i.e. the same work as LAYOUT_CHANGED.
 *      Reserving SITE_UNREACHABLE for "nobody answered" keeps it meaning
 *      something an on-call engineer can act on without reading our source.
 *
 *   4. EMPTINESS fourth, and only on positive evidence.
 *
 *   5. LAYOUT_CHANGED as the default, carrying the selector that was missing.
 */
function classifyEmptyPage(
  page: PageProbe,
  httpStatus: number | null,
  fail: FailFn
): ExtractionFailure | null {
  const context =
    `title=${JSON.stringify(page.title)} status=${httpStatus ?? "n/a"} ` +
    `text=${JSON.stringify(page.textExcerpt)}`;

  if (page.challengeDetected) {
    return fail(
      "CAPTCHA_PRESENT",
      "portal presented a human-verification challenge; extraction abandoned " +
        `without attempting to solve or bypass it -- ${context}`
    );
  }

  if (page.throttleDetected || httpStatus === 429) {
    return fail(
      "RATE_LIMITED",
      `portal signalled throttling (${httpStatus === 429 ? "HTTP 429" : "page text"}) -- ${context}`
    );
  }

  if (httpStatus !== null && httpStatus >= 400) {
    if (httpStatus === 404 || httpStatus === 410) {
      return fail(
        "LAYOUT_CHANGED",
        `portal returned HTTP ${httpStatus} for the configured URL; the page has moved ` +
          `or been withdrawn -- ${context}`,
        { selector: ROW_ANCHOR_SELECTOR }
      );
    }
    return fail("SITE_UNREACHABLE", `portal returned HTTP ${httpStatus} -- ${context}`);
  }

  // Positive evidence of emptiness, in either of the two forms a real portal
  // offers it: it said so, or it rendered the grid and the grid has no rows.
  if (page.emptyMarkerFound || (page.resultsRegionFound && page.regionRowCount === 0)) {
    return null;
  }

  return fail(
    "LAYOUT_CHANGED",
    `portal loaded but no data rows matched ${ROW_ANCHOR_SELECTOR} and the page offered ` +
      `no evidence of being legitimately empty (results region ` +
      `${page.resultsRegionFound ? "found" : "NOT found"}) -- ${context}`,
    { selector: ROW_ANCHOR_SELECTOR }
  );
}

/* ---------------------------------------------------------------- parsing */

/** "detail.asp?recid=7&licnum=0433901" -> 7 */
function parseRecordId(href: string): number {
  const match = /[?&]recid=(\d+)/.exec(href);
  if (!match) {
    throw new Error(`portal row has no recid in its detail link: ${JSON.stringify(href)}`);
  }
  // Integer, not string. GenericRestTest_JSON.test_order casts getValue("id")
  // directly to (Integer); a quoted id is a ClassCastException, not a sort bug.
  return Number.parseInt(match[1], 10);
}

/** "Gwenborough, KN 92998-3874" -> city / state / zipcode */
function parseCityStateZip(line: string): { city: string; state: string; zipcode: string } {
  const match = /^(.+),\s*([A-Za-z]{2})\s+([0-9][0-9-]*)$/.exec(line);
  if (!match) {
    throw new Error(`unparseable city/state/ZIP line: ${JSON.stringify(line)}`);
  }
  // zipcode stays a string: "92998-3874" is not a number and "05401" would lose
  // its leading zero if it became one.
  return { city: match[1].trim(), state: match[2].toUpperCase(), zipcode: match[3] };
}

/** "04/12/1998" -> "1998-04-12". Portal prints US order; JSON gets ISO-8601. */
function parseDate(printed: string): string {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(printed);
  if (!match) {
    throw new Error(`unparseable date: ${JSON.stringify(printed)}`);
  }
  return `${match[3]}-${match[1]}-${match[2]}`;
}

function toRecord(row: RawRow): LicenseRecord {
  if (row.addressLines.length < 2) {
    throw new Error(
      `address cell did not split into street + city/state/ZIP: ${JSON.stringify(row.addressLines)}`
    );
  }
  const [street, ...rest] = row.addressLines;
  const { city, state, zipcode } = parseCityStateZip(rest[rest.length - 1]);

  return {
    id: parseRecordId(row.href),
    licenseNumber: row.licenseNumber,
    name: row.name,
    classification: row.classification,
    status: row.status,
    // Nested on purpose. test_singleRetrieve_NestedJSONPath retrieves
    // "/1:$.address" asking for city and zipcode; a flat record fails it.
    address: { street, city, state, zipcode },
    issued: parseDate(row.issued),
    expires: parseDate(row.expires),
  };
}

/**
 * Row-level parse failures are LAYOUT_CHANGED, not UNCLASSIFIED.
 *
 * "The address cell no longer splits into two lines" and "the detail link no
 * longer carries recid" are layout changes with extra steps -- the page still
 * rendered, our understanding of it is what broke. Naming them correctly is the
 * difference between an engineer opening the extractor and an engineer paging
 * whoever runs the portal.
 */
function toRecords(rows: RawRow[], fail: FailFn): LicenseRecord[] {
  try {
    return rows.map(toRecord);
  } catch (error) {
    throw fail(
      "LAYOUT_CHANGED",
      `portal rows no longer parse into records: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { selector: ROW_ANCHOR_SELECTOR, cause: error }
    );
  }
}

/* ------------------------------------------------------------- simulation */

/**
 * Messages for SIMULATE_FAILURE. Written to read exactly like the real ones so a
 * demo shows what an operator would actually see, with `simulated: true` as the
 * only difference -- and that flag is on the diagnostics record, not buried in
 * prose, so nothing can be mistaken for a genuine incident later.
 */
const SIMULATED_MESSAGES: Record<Exclude<SimulatableOutcome, "NO_RESULTS">, string> = {
  SITE_UNREACHABLE: "simulated: portal did not load (net::ERR_CONNECTION_REFUSED)",
  RATE_LIMITED: "simulated: portal signalled throttling (HTTP 429)",
  CAPTCHA_PRESENT:
    "simulated: portal presented a human-verification challenge; extraction abandoned " +
    "without attempting to solve or bypass it",
  LAYOUT_CHANGED: `simulated: no data rows matched ${ROW_ANCHOR_SELECTOR}`,
  TIMEOUT: "simulated: extraction exceeded its deadline",
};

/* ---------------------------------------------------------------- entry pt */

/**
 * Run one extraction against the portal, bounded by a hard deadline.
 *
 * Resolves with records -- possibly ZERO records, which is a success. Rejects
 * with an ExtractionFailure carrying a named mode, or (only when something
 * genuinely unanticipated happens, e.g. Chromium refusing to launch) with the
 * original error for the caller to label UNCLASSIFIED.
 *
 * The deadline is enforced two ways on purpose. context.setDefaultTimeout gives
 * Playwright a chance to fail a single operation cleanly with a useful error;
 * the Promise.race is the backstop for everything that is not a Playwright
 * operation -- a launch that never returns, a page that resolves goto() and
 * then spins. Only the race actually guarantees this function settles, which is
 * the property the caller's infinite HTTP timeout depends on.
 */
export async function extractLicenses(
  timeoutMs: number = EXTRACT_TIMEOUT_MS
): Promise<LicenseRecord[]> {
  const startedAt = Date.now();
  const fail = makeFail(startedAt);

  // Simulation short-circuits before Chromium is touched. Deliberate: a demo of
  // "the site is unreachable" should not cost a browser launch, and a demo of
  // "the extraction timed out" should not cost the timeout.
  const simulate = simulatedOutcome();
  if (simulate !== null) {
    if (simulate === "NO_RESULTS") {
      // The whole point. An empty result is a result.
      return [];
    }
    throw new ExtractionFailure({
      mode: simulate,
      message: SIMULATED_MESSAGES[simulate],
      url: PORTAL_URL,
      // Report the deadline rather than ~0ms, so the elapsed field in a
      // simulated TIMEOUT tells the same story a real one would.
      elapsedMs: simulate === "TIMEOUT" ? timeoutMs : Date.now() - startedAt,
      selector: simulate === "LAYOUT_CHANGED" ? ROW_ANCHOR_SELECTOR : undefined,
      simulated: true,
    });
  }

  let context: BrowserContext | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new ExtractionFailure({
          mode: "TIMEOUT",
          message: `extraction exceeded ${timeoutMs}ms deadline`,
          url: PORTAL_URL,
          elapsedMs: Date.now() - startedAt,
        })
      );
      // Tear the context down from under the hung work. Without this the page
      // keeps running after we have already answered, and a slow leak of live
      // contexts is how a long-running scraper eventually eats the box.
      context?.close().catch(() => {});
    }, timeoutMs);
    // Do not hold the event loop open just to enforce a deadline.
    timer.unref?.();
  });

  const work = (async () => {
    const browser = await getBrowser();
    context = await browser.newContext();
    context.setDefaultTimeout(timeoutMs);
    context.setDefaultNavigationTimeout(timeoutMs);

    const { probe: result, httpStatus } = await probe(context, MARKERS, fail);

    if (result.rows.length === 0) {
      const classified = classifyEmptyPage(result, httpStatus, fail);
      if (classified !== null) throw classified;
      // NO_RESULTS. Not an error, not a fallback, not a 500. An empty array,
      // which the server will serve as 200 [] -- and which Kinetic's
      // test_emptyCount and test_emptyRetrieve require it to.
      return [];
    }

    reportPhase("parsing", `${result.rows.length} rows`);
    // Rows present means we understood the page; the marker heuristics above are
    // not consulted at all on this path. Successful extraction is its own
    // strongest evidence, and letting a stray "slow down" in a page footer
    // invalidate ten good records would be a false alarm with real cost.
    return toRecords(result.rows, fail);
  })();

  // If the deadline wins the race, `work` is still in flight and will almost
  // certainly reject once we close its context out from under it. Nobody is
  // awaiting it by then, so without this no-op handler Node raises an
  // unhandledRejection -- which, under --unhandled-rejections=throw, would kill
  // the service on the one code path whose entire job is to keep it alive.
  work.catch(() => {});

  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    // Contexts are per-request; the browser is not. Closing this releases the
    // page and its memory while leaving the expensive process alive.
    await (context as BrowserContext | null)?.close().catch(() => {});
  }
}
