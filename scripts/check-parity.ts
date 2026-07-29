#!/usr/bin/env node
//
// Assert that the fallback fixture still matches what the portal page renders.
//
//   node scripts/check-parity.ts
//
// WHY THIS EXISTS
// ---------------
// src/data/licenses.ts is the fallback the service serves when Chromium is
// unavailable. A fallback that has silently drifted from the real source is
// worse than no fallback: it answers confidently with data nobody has checked
// in months. Since both sides are in this repo, drift is mechanically
// detectable, so it should be mechanically detected.
//
// It is deliberately NOT part of run-conformance.sh. Kinetic's suite proves the
// bridge contract; this proves an internal invariant. Mixing them would make a
// green conformance run mean two different things.

import { extractLicenses, closeBrowser } from "../src/source/portal-extractor.ts";
import { licenses as fixture } from "../src/data/licenses.ts";

const scraped = await extractLicenses();

// Compare as canonical JSON rather than field by field: a new column added to
// the page and to the extractor but forgotten in the fixture is exactly the
// drift this is looking for, and a field-by-field check on known keys misses it.
const canonical = (records: unknown[]) => JSON.stringify(records, null, 2);

const left = canonical(scraped);
const right = canonical(fixture);

if (left === right) {
  process.stdout.write(`PARITY OK: ${scraped.length} records match src/data/licenses.ts\n`);
  await closeBrowser();
  process.exit(0);
}

process.stderr.write("PARITY FAILED: extracted records differ from src/data/licenses.ts\n\n");

// Print the first differing record rather than a whole-document diff; with ten
// records the useful signal is "which row" and "which field", not a wall of
// unchanged JSON.
const max = Math.max(scraped.length, fixture.length);
for (let i = 0; i < max; i++) {
  const a = JSON.stringify(scraped[i]);
  const b = JSON.stringify(fixture[i]);
  if (a !== b) {
    process.stderr.write(`  index ${i}\n    page:    ${a ?? "(missing)"}\n    fixture: ${b ?? "(missing)"}\n`);
  }
}

await closeBrowser();
process.exit(1);
