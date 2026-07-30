# kinetic-headless-bridge

**A Kinetic bridge whose data source is a headless browser.**

Verified against Kinetic Data's own bridge-adapter conformance suite — 16 tests, zero failures —
using their `kinetic-bridgehub-adapter-generic-rest` unmodified.

---

## The problem

Somewhere in a Kinetic customer's org, there is a person re-typing data out of a web portal into
a form, inside a workflow that automates every other step.

Kinetic publishes bridge adapters for REST, JDBC, and LDAP. All of them assume the target system
exposes **something programmatic** — an API, a database, a directory. The systems that break that
assumption are legacy government portals and vendor web apps whose only interface is a page behind
a service-account login, and they are common in exactly the segments Kinetic sells into.

There is no browser-backed integration path in the published catalog.

## What this is

A Node service that speaks the contract Kinetic's generic REST bridge adapter already expects. When
the adapter asks it for records, it drives headless Chromium over a portal that has no API,
extracts the rows, validates them against a schema, and returns typed JSON.

From Kinetic's side it is indistinguishable from a REST-backed bridge — because it *is* one.

**The point:** a Kinetic bridge cannot tell whether the far end of the socket is a database, a SOAP
gateway, or a browser reading a table someone's IT department last touched in 2006. It only cares
that the answer has the right shape.

## The proof

Kinetic's own JUnit conformance suite, unmodified, against this service:

```
======================= VERDICT =======================
  [PASS] test_order                      [PASS] test_emptyRetrieve
  [PASS] test_invalidStructure           [PASS] test_singleRetrieve
  [PASS] test_singleRetrieveWithParams   [PASS] test_multipleRetrieve
  [PASS] test_singleRetrieve_NestedJSONPath  [PASS] test_emptySearch
  [PASS] test_emptyCount                 [PASS] test_multipleSearch
  [PASS] test_simpleCount
  [SKIP] × 5  (pagination + ordering — config declares neither supported)

  tests=16  failures=0 errors=0  skipped=5
  RESULT: GREEN
=======================================================
```

And the service's own audit log, proving the records came from a browser and not a fixture:

```
200  /licenses         records=10  origin=browser        sourceMs=759
200  /licenses         records=10  origin=browser-cache  sourceMs=0
200  /licenses/1       records=1   origin=browser        sourceMs=170
404  /                 records=0   origin=-
...
origin tally: {'browser': 2, 'browser-cache': 10}
```

Raw output is committed under [`evidence/`](evidence/). Reproduce it with one command — see
[Run it yourself](#run-it-yourself).

> **Note on `BUILD SUCCESS`:** the adapter's `pom.xml:145` sets `<testFailureIgnore>true</...>`, so
> Maven prints success even when tests fail. The numbers above come from the surefire report, which
> is the only real verdict. `scripts/run-conformance.sh` parses that report and exits non-zero on
> red.

## How it works

```
Kinetic form / workflow
        │
        ▼
Kinetic Agent  (Tomcat; adapter jars load from its lib/ dir)         ← Kinetic's
        │
        ▼
kinetic-bridgehub-adapter-generic-rest  v1.0.2, MIT, UNMODIFIED      ← Kinetic's
        │   HTTP GET + Basic auth, expects JSON
        ▼
this service  (Node + TypeScript)                                    ← this repo
        │   Playwright
        ▼
a portal whose only interface is a web page
```

## One request, end to end

The diagram above, as an actual exchange. Nothing below is mocked — it is a real run, captured.

**1. Start the service.**

```bash
npm start
```

```
kinetic-headless-bridge listening on http://0.0.0.0:3000
  structure:   /licenses
  diagnostics: /diagnostics
  source:      browser -> file://.../fixtures/state-portal/verify-search.html
               (headless, timeout 15000ms, ttl 5000ms)
  from inside a Docker container, reach it at http://host.docker.internal:3000
```

No browser has launched yet. Chromium starts on the first request that needs data, not at boot.

**2. The request.** This is byte-for-byte what Kinetic's generic REST bridge adapter sends when a
form asks the bridge for records — `GET`, Basic auth, JSON, and a trailing `?` the adapter appends
unconditionally even when the qualification is empty:

```http
GET /licenses? HTTP/1.1
Host: localhost:3000
Authorization: Basic a2luZXRpYzpicmlkZ2UtZGVtbw==
Content-Type: application/json
Accept: application/json
```

That header decodes to `kinetic:bridge-demo` — the credentials from
`bridge-config-json.yml`. Reproduce it yourself with:

```bash
curl -u kinetic:bridge-demo "http://localhost:3000/licenses?"
```

**3. What that one request causes.** Arrival of the GET is the entire trigger. There is no
scheduler, no queue, no long-running bot:

```
authenticate  ->  route  ->  launch Chromium  ->  navigate to the portal
              ->  wait for the results grid  ->  read the DOM
              ->  parse rows  ->  validate against the schema  ->  respond
```

**4. The response.**

```http
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8
content-length: 2656
```

```json
[
  {
    "id": 1,
    "licenseNumber": "0987654",
    "name": "Graham & Sons Electrical, Inc.",
    "classification": "C-10 Electrical",
    "status": "ACTIVE",
    "address": {
      "street": "1420 Kulas Light",
      "city": "Gwenborough",
      "state": "KN",
      "zipcode": "92998-3874"
    },
    "issued": "1998-04-12",
    "expires": "2027-04-30"
  }
]
```

Ten records, one shown. `address` is nested because Kinetic's JSON-root accessor reads it that
way — `retrieve()` with a qualification of `/1:$.address` and fields `city,zipcode` pulls two
values out of that object. On the page, those four address fields are a single `<td>` split by
`<br>`.

**5. What it cost, from the service's own audit log.**

```
200  /licenses  records=10  origin=browser  sourceMs=907  totalMs=910
```

**907 of 910 milliseconds was the browser.** The HTTP layer is a rounding error. That single line
is the architectural claim as a measurement: the browser *is* the request, not a background job
that happens to be running nearby.

A second identical request within `EXTRACT_TTL_MS` reports `origin=browser-cache, sourceMs=0`.

## Three contexts, and they are not the same thing

Easy to conflate, so stated plainly:

| | Driven by | Kinetic code? | Docker/Java? | Servers | Portal page |
|---|---|---|---|---|---|
| `npm run conformance` | **Kinetic's** JUnit suite → **their** unmodified adapter | **yes** | **yes** | 1 | always `verify-search.html` |
| `npm test` | Node's `fetch()` | **no** | **no** | **13**, one per scenario | a different fixture per case |
| `curl` (above) | you | no | no | 1 | whichever `PORTAL_URL` is set |

Two consequences worth internalizing:

- **`npm test` never touches Kinetic's adapter.** It spawns its own service processes and drives
  them over plain HTTP to check *this* service's behavior when a portal breaks. It proves the
  operational thesis, not the integration.
- **`npm run conformance` never varies the page.** All sixteen of Kinetic's tests read the same
  `verify-search.html`; what changes between them is the *query* — structure, qualification,
  fields. The five broken fixtures exist only for `npm test`.

Which is why they are separate commands with separate verdicts. One green light should mean exactly
one thing.

## What is and isn't unmodified

Stated precisely, because it matters and an engineer will check:

| | |
|---|---|
| **Unmodified** | `kinetic-bridgehub-adapter-generic-rest` — every `.java` file, untouched |
| **Unmodified** | `GenericRestTest_JSON`, and the 14 inherited tests in `BridgeAdapterTestBase` |
| **Mine** | `bridge-config-json.yml` — `Structure`, `Fields`, credentials, `URL Origin`. Configuration, not code |
| **Mine** | Everything in this repo |

No Kinetic source was changed to make these tests pass.

## Four things in the adapter source that shaped this design

Not a bug list. These are *why the service is built the way it is.*

**1. Error detail cannot cross the bridge boundary.**
`GenericRestApiHelper.java:87-102` switches on the HTTP status code and throws hardcoded strings —
`"404: Page not found"`, `default: "Unexpected response from server"`. **The response body is
discarded.** So a rich error payload is unreadable on the Kinetic side. This service therefore
fails loudly with a non-2xx *and* records full detail locally under a correlation ID, plus exposes
a `/diagnostics` structure a second bridge model can actually read.

**2. There is no HTTP timeout.**
`GenericRestApiHelper.java:48` uses `HttpClients.createDefault()`. Apache HttpClient 4.5 defaults
to infinite. A hung data source holds an Agent thread forever. This service enforces its own hard
deadline, because the adapter never will.

**3. `count()` fetches the entire result set.**
`GenericRestAdapter.java:150` calls `getResultsArray(request)` and then `.size()`. Kinetic forms
commonly call count-then-search, so a naive implementation costs two full browser runs per user
interaction. Hence the memoization below.

**4. `retrieve()` already enforces single-record semantics.**
`GenericRestAdapter.java:174-177` throws on more than one match and returns an empty `Record` on
zero. That behavior is inherited, not reimplemented here.

## Performance

One Chromium per process, a fresh context per request, and short-TTL memoization keyed on the
qualification (the cache stores the *promise*, so concurrent requests share one run).

| | |
|---|---|
| Cold extraction (browser launch included) | ~760ms |
| Warm extraction (browser reused) | ~170–190ms |
| **Full 16-test suite** | **2 browser runs instead of 12** |

That last row is the point of finding #3. Twelve data requests, two browser launches.

## Failure modes

The dangerous automation failure is not the one that throws. It is the one where every layer
reports success and the work quietly didn't happen — the selector stopped matching, the extractor
returned zero rows, the bridge answered `200 []`, the workflow read "no licenses found" and routed
the request as a clean negative. Nothing is red. Nobody is paged. The answer is simply wrong, and
stays wrong until someone notices months of decisions made on an empty array.

Six named outcomes, each detected separately and each logged distinctly:

| Mode | Detected by | HTTP | What the operator should do |
|---|---|---|---|
| `SITE_UNREACHABLE` | navigation failed (`net::ERR_*`) | `502` | is the portal up? |
| `LAYOUT_CHANGED` | page loaded, row anchor absent, **no evidence of emptiness** | `502` | fix the selector — record names it |
| `TIMEOUT` | extraction exceeded its hard deadline | `504` | portal is slow or hung |
| `RATE_LIMITED` | HTTP 429, or a throttle interstitial | `429` | back off; add delay |
| `CAPTCHA_PRESENT` | challenge text or widget in the DOM | `502` | **stop.** Talk to the site owner |
| `NO_RESULTS` | results grid rendered empty, or an explicit "no records found" | **`200 []`** | nothing. This is correct. |

**`NO_RESULTS` is not a failure.** An empty result set is an answer, and Kinetic's own
`test_emptyCount` / `test_emptyRetrieve` assert it is `200` with `[]`. Treating emptiness as an
error is the mirror-image mistake to treating breakage as success: it cries wolf, operators learn to
ignore the bridge, and the next real failure gets ignored with it.

### Telling "empty" apart from "broken"

These two look identical if you ask one question ("are there rows?"). They separate cleanly if you
require **positive evidence of emptiness** — a results grid that rendered correctly and contains
nothing, or a page that says so in words. Absence of rows *plus* absence of that evidence is not
emptiness; it is a page we no longer understand, and its name is `LAYOUT_CHANGED`.

The asymmetry is deliberate. To call a page empty we demand proof; to call it broken we demand
nothing. A genuinely empty page whose empty-state markup we fail to recognise gets reported as
`LAYOUT_CHANGED` — a false alarm costing an engineer ten minutes. The opposite error costs a
business a month of decisions made on an empty array. When the two error directions have wildly
different costs, the classifier should not be balanced.

### Loud across the boundary, detailed on this side

Finding #1 above is the constraint: `handleFailedRequest(int)` switches on the status code and
discards the body. So mode, selector, URL, elapsed time and correlation ID cannot cross the bridge.

What crosses is the status code — and that is the part that matters most, because a non-2xx makes
the adapter raise a `BridgeError` and the Kinetic workflow **fail visibly**, instead of receiving a
healthy-looking empty result. Loud comes free; detail needs a side channel.

So there is a side channel. `GET /diagnostics` returns recent failures as ordinary records in the
same shape `/licenses` uses — flat objects, integer `id`, singly retrievable, field-filterable —
so a Kinetic administrator points a **second bridge model** at it with no new code:

```
Structure: "/diagnostics"     Fields: "id,ts,mode,message,correlationId"
```

and a workflow's error handler can read why something failed and put it in front of a human.

```bash
curl -su kinetic:bridge-demo localhost:3000/diagnostics | head -20
curl -su kinetic:bridge-demo 'localhost:3000/diagnostics?mode=LAYOUT_CHANGED'
curl -su kinetic:bridge-demo localhost:3000/diagnostics/1
```

Each record carries the full message, the selector that was missing, the URL, the elapsed time,
`servedAs`, and `kineticMessage` — the exact hardcoded sentence the operator saw instead of any of
it. Someone reporting "it said *Unexpected response from server*" can grep for that string and land
on the real cause.

**Be clear about what this does not solve.** The correlation ID cannot cross the boundary either, so
a workflow cannot ask for *its own* failure by ID. The join it can make is temporal — "the most
recent failure" — which is why `/diagnostics` returns newest-first and record zero is the answer.
Under concurrent load that is a heuristic, not a proof. What the correlation ID *does* join reliably
is this service's own artifacts: the response body, the `x-bridge-correlation-id` header, the audit
line and the stderr JSON all carry it. Claiming end-to-end request correlation through an adapter
that discards response bodies would be a lie, and a checkable one.

### The fallback default was reversed, on purpose

M2 shipped with `BRIDGE_FALLBACK=on`: a failed browser run quietly served the hardcoded array from
`src/data/licenses.ts` and answered `200`. The reasoning was "the demo going down in front of an
audience is worse than losing the live-extraction story" — which optimises for the demo and against
the buyer.

Consider what it does in a deployment. The portal changes its markup. Extraction breaks. The service
answers `200` with ten licenses that were accurate the day someone typed them into a TypeScript
file. The workflow validates one, finds it `ACTIVE`, approves a permit. Every layer reports success.

It now **defaults to off**. The knob remains for the one honest case — a rehearsed demo on a laptop
with no Chromium — and when it is on the masking is disclosed three ways: the startup banner, the
audit log (`origin: fixture-fallback`), and every diagnostics record (`servedAs`).

`run-conformance.sh` also fails the run if any response was served that way. A green suite against
fixture data would be the exact false green this whole section argues against, so it is checked
rather than left to whoever remembers to grep the log. The verdict prints the tally:

```
  provenance: browser=2, browser-cache=10
```

### Watch it happen

```bash
npm run demo            # headed Chromium, slow-mo, holds the page, prints the records
npm run demo:failure    # same, against a genuinely redesigned page -> LAYOUT_CHANGED
```

`npm run demo` opens a visible browser, narrates each phase to stderr as it happens (the phases come
from the extractor itself, not a guessed script), and prints the extracted JSON plus the same
`origin` / `sourceMs` / record-count line the server writes into `evidence/audit.log`. It calls
`getLicenseSnapshot()` — the exact function the HTTP handler calls — so what you watch is the
request path, not a demo-shaped imitation of it.

```
      6ms  launching-browser  HEADED (visible window), slowMo 300ms, holding page 3000ms after read
    986ms  navigating  file:///.../fixtures/state-portal/verify-search.html
   1011ms  waiting-for-grid  5000ms budget
   1082ms  reading-dom  a[href*="detail.asp?recid="]
   1089ms  holding  3000ms
   1289ms  parsing  10 rows
   1297ms  extracted 10 records  origin=browser
```

### Watch the *whole* loop

`npm run demo` shows the bottom half only. It calls `getLicenseSnapshot()` directly, so nothing above
this service is involved — no adapter, no HTTP, no Kinetic. Useful for watching extraction, but it
does not demonstrate the claim.

The claim is that **Kinetic's adapter asks and a browser answers.** To watch that end to end:

```bash
npm run demo:conformance
```

That is `run-conformance.sh` with `HEADLESS=false SLOW_MO=150`. Kinetic's unmodified JUnit suite runs
inside Docker, drives their unmodified bridge adapter over HTTP to this service, and **a visible
Chromium window opens and reads the portal while the tests execute.** The verdict at the end is the
same `tests=16 failures=0 errors=0`.

Every arrow in the [How it works](#how-it-works) diagram is exercised, and you can see the one that
matters happen on screen.

Two things worth noticing while you watch:

- **Two browser launches, not twelve.** Eleven of the thirteen requests are served from the
  memoization described in finding #3. The window opens, closes, and opens once more — that gap is
  the cache doing its job.
- **The `404 /` request never launches a browser at all.** `test_invalidStructure` is routed and
  rejected before the data source is touched, so an unknown structure costs nothing.

The failure path prints the mode, correlation ID, status, selector and the diagnostics record —
never a stack trace. A stack trace answers "where in our code did this surface", which is the wrong
question in front of an audience and usually the wrong one in production.

Three env vars control this, all defaulting to the invisible zero-cost setting because
`run-conformance.sh` runs unattended: `HEADLESS` (default `true`), `SLOW_MO` (ms, default `0`),
`DEMO_HOLD_MS` (ms, default `0`). See `.env.example`.

### Demonstrating a mode without a broken site

```bash
SIMULATE_FAILURE=LAYOUT_CHANGED npm start        # then curl /licenses and /diagnostics
SIMULATE_FAILURE=CAPTCHA_PRESENT npm run demo
SIMULATE_FAILURE=NO_RESULTS npm start            # answers 200 [] -- proves emptiness is not an error
```

Accepts any of the six. Simulated failures are flagged `simulated: true` on their diagnostics record,
so a demo can never be mistaken for a genuine incident weeks later. An unrecognised value **refuses
to start** rather than being ignored — a typo'd simulation that silently did nothing would leave you
convinced you had demonstrated a failure when you had demonstrated a working scrape.

The hook short-circuits before Chromium launches, so `SIMULATE_FAILURE` runs have no window to
watch. To see a *real* failure in a real browser, use `npm run demo:failure`, or point `PORTAL_URL`
at one of the broken fixtures:

| Fixture | Outcome |
|---|---|
| `verify-search.html` | 10 records — the happy path |
| `verify-search-empty.html` | grid renders, zero rows → `200 []` |
| `verify-search-empty-notice.html` | "no records were found" notice → `200 []` |
| `verify-search-relayout.html` | redesigned to divs, anchors gone → `LAYOUT_CHANGED` |
| `verify-search-throttled.html` | "too many requests" interstitial → `RATE_LIMITED` |
| `verify-search-captcha.html` | challenge interstitial → `CAPTCHA_PRESENT` |
| any path that does not exist | → `SITE_UNREACHABLE` |

`verify-search-relayout.html` is the important one. The page is **intact** — it loads in 40ms,
returns `200`, and a human sees ten perfectly good licenses. Every naive extractor returns zero rows
against it, and every extractor that reads zero rows as "no matches" reports success. That is the
silent failure, in one file.

### Tests

```bash
npm test        # 19 cases, 133 assertions, ~40s
```

Each case boots the real service as a child process and talks to it over real HTTP, because the
properties under test are properties of the *boundary* — the status code the adapter sees, the body
a curl sees, what lands in the audit log. A unit test of the classifier would pass while the server
mapped every mode to `200`.

Every mode is reached twice: once from a genuinely broken page (proving detection works) and once
through `SIMULATE_FAILURE` (proving the demo hook produces the same observable behaviour, so this
README is not lying). It also asserts the things that are easy to claim and easy to quietly lose — a
successful extraction records *nothing* in diagnostics, `/diagnostics` still answers while extraction
is broken, and `BRIDGE_FALLBACK=on` discloses what it masks.

**It is deliberately not part of `run-conformance.sh`.** That script means exactly one thing —
"Kinetic's contract holds against live extraction" — and it is quotable because it means only that.

## Honest limits

- **No per-end-user audit attribution is possible.** The adapter authenticates as one configured
  service account; no Kinetic end-user identity propagates across the bridge. The audit log records
  the Basic-auth principal and says so. Claiming otherwise to an audit-trail buyer would be a lie.
- **A live Kinetic instance was never used.** Community Edition signup routes to a sales call, so
  this was built against the published adapter and conformance suite instead. Bridges and bridge
  models are configured in the Platform Console, so an end-to-end screenshot inside Kinetic is not
  part of this repo. The conformance suite is the substitute.
- **CAPTCHAs are detected and surfaced, never solved or evaded.** By design.
- **Smartcard auth (CAC/PIV) is out of scope and always will be.** A headless browser cannot
  present a hardware certificate with a PIN.
- **The extraction selector is a real coupling.** It keys on the detail link
  (`a[href*="detail.asp?recid="]`), the most stable anchor in that markup. A portal that renamed its
  detail route would break it — deliberately loudly, never as a silent empty result.

## Isn't this just RPA?

No, and the difference is architectural.

RPA is a scheduled bot on a licensed VM with its own orchestrator, its own audit trail, and its own
failure surface: a second automation platform running alongside your workflow engine.

This is a **synchronous, request-scoped bridge inside** the existing governed workflow. No
orchestrator, no bot licensing, schema-validated output, and failures land in Kinetic's error path
rather than a robot console. The browser session is created by an inbound HTTP request and dies
when that request completes.

## The demo target is a fixture, on purpose

`fixtures/state-portal/verify-search.html` is a hand-written stand-in for a 2005-era state
licensing board results page: HTML 4.01 Transitional, table layout, presentational `<font>` tags, a
decoy criteria table above the real grid, spacer rows interleaved in the data, street/city/state/ZIP
mashed into one cell split by `<br>`, and the integer primary key hidden in `detail.asp?recid=N`.
It is deliberately not clean — if it were a tidy list with `data-` attributes, the extraction layer
would prove nothing.

**Nothing in this repo fetches a live third-party site.** No external stylesheets, scripts, or
fonts; it renders identically offline. That is a terms-of-service decision, not a limitation — a
repo that scrapes a portal whose terms haven't been cleared is worse than no repo.

## Run it yourself

Requires Docker and Node ≥ 22.6. No local JDK or Maven needed — Kinetic's own `build.sh` runs the
Java toolchain in a container.

```bash
git clone <this repo> && cd kinetic-headless-bridge
npm ci && npx playwright install chromium

# Kinetic's adapter + conformance suite (one level up)
git clone --depth 1 https://github.com/kineticdata/peripherals-utilities.git \
  ../reference/peripherals-utilities

./scripts/run-conformance.sh
```

Two things that will otherwise cost you an hour:

- **`URL Origin` must be `http://host.docker.internal:3000`**, not `localhost`. The tests execute
  inside the Maven container, where `localhost` is the container.
- **`-Dtest=GenericRestTest_JSON` is required.** Kinetic's default build runs only
  `GenericRestQualificationParserTest`; the other four test classes carry a suffix after `Test` and
  miss surefire's default `**/*Test.java` include. The script passes it for you.

To prove the suite is really exercising this service, break it on purpose:

```bash
BRIDGE_PASS=wrong-password ./scripts/run-conformance.sh
```

The result is `failures=2 errors=7 skipped=5` — seven tests error with `401: Unauthorized`, two fail
on assertions after catching the error, and **two still pass.** `test_invalidStructure` and
`test_multipleRetrieve` only assert that *an* error occurred, not which one, so a completely
misconfigured bridge satisfies them.

(Note the env var rather than editing `bridge-config-json.yml`. The script reads the credentials the
adapter will send *out of* that file — the previous version hardcoded them in its health-check curl,
which is how a probe could pass while all sixteen tests 401'd. It now also warns up front when the
service and the adapter disagree, so the mismatch is stated rather than discovered.)

That is finding #1 with the mask off: because the response body is discarded, the conformance suite
cannot distinguish a wrong password from a wrong structure. An error that doesn't say why is nearly
as useless as no error — which is exactly the argument for how this service reports failure.

## License

MIT.
