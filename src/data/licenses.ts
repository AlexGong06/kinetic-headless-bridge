/**
 * The record shape, plus a hardcoded copy of it used as a fallback.
 *
 * As of M2 the live data source is a headless browser reading a legacy
 * licensing portal (see ../source/portal-extractor.ts). This module is NOT that
 * source. It exists for two reasons:
 *
 *   1. It is the type contract. Both the extractor and the server agree on
 *      `LicenseRecord`, so a change to the page's columns fails at the seam
 *      rather than silently reshaping the JSON Kinetic sees.
 *
 *   2. It is the fallback. A browser is a far less reliable dependency than a
 *      static array: Chromium can fail to launch, a page can hang, a CI box can
 *      be missing the browser binary. When BRIDGE_SOURCE=fixture, or when the
 *      browser path fails and BRIDGE_FALLBACK is on, requests are served from
 *      here. A Playwright failure degrades the demo's *provenance*, not its
 *      availability -- and the audit log records which one answered, so nobody
 *      is fooled about where a given response came from.
 *
 * The values below mirror fixtures/state-portal/verify-search.html row for row.
 * They are kept in sync by hand and asserted on by scripts/check-parity.ts --
 * if the page and this array drift, that script fails loudly rather than the
 * fallback quietly serving stale data.
 *
 * Shape constraints imposed by Kinetic's GenericRestTest_JSON, none of them
 * negotiable:
 *   - `id` is an integer, not a string. test_order casts getValue("id")
 *     straight to (Integer); a quoted "1" throws ClassCastException.
 *   - `id` values must be distinct and orderable -- test_order asserts
 *     records[0].id > records[1].id after a DESC sort.
 *   - the record with id 1 must carry a nested `address` object containing
 *     `city` and `zipcode`; test_singleRetrieve_NestedJSONPath retrieves
 *     "/1:$.address" with exactly those two fields.
 *   - every record must have the fields named in bridge-config-json.yml
 *     (`id,licenseNumber`).
 */

export interface LicenseAddress {
  street: string;
  city: string;
  /** Two-letter state as printed on the portal. Fictional state: Kinetica. */
  state: string;
  /** Kept as a string: leading zeros and ZIP+4 hyphens are not numbers. */
  zipcode: string;
}

export interface LicenseRecord {
  /** Portal's internal row id, parsed out of detail.asp?recid=N. Integer. */
  id: number;
  /** Printed licence number. String, because leading zeros are significant. */
  licenseNumber: string;
  name: string;
  classification: string;
  /** ACTIVE | EXPIRED | SUSPENDED | REVOKED, as printed. */
  status: string;
  address: LicenseAddress;
  /** ISO-8601. The portal prints MM/DD/YYYY; normalisation happens on extract. */
  issued: string;
  expires: string;
}

export const licenses: LicenseRecord[] = [
  {
    id: 1,
    licenseNumber: "0987654",
    name: "Graham & Sons Electrical, Inc.",
    classification: "C-10 Electrical",
    status: "ACTIVE",
    address: { street: "1420 Kulas Light", city: "Gwenborough", state: "KN", zipcode: "92998-3874" },
    issued: "1998-04-12",
    expires: "2027-04-30",
  },
  {
    id: 2,
    licenseNumber: "0871233",
    name: "Howell Plumbing & Heating LLC",
    classification: "C-36 Plumbing",
    status: "ACTIVE",
    address: { street: "88 Victor Plains", city: "Wisokyburgh", state: "KN", zipcode: "90566-7771" },
    issued: "2003-09-01",
    expires: "2026-08-31",
  },
  {
    id: 3,
    licenseNumber: "0764519",
    name: "Bauch Roofing Co.",
    classification: "C-39 Roofing",
    status: "EXPIRED",
    address: { street: "9 Douglas Extension", city: "McKenziehaven", state: "KN", zipcode: "59590-4157" },
    issued: "1991-06-17",
    expires: "2019-06-30",
  },
  {
    id: 4,
    licenseNumber: "0655280",
    name: "Lebsack General Contracting",
    classification: "B General Building",
    status: "ACTIVE",
    address: { street: "517 Hoeger Mall", city: "South Elvis", state: "KN", zipcode: "53919-4257" },
    issued: "2011-02-28",
    expires: "2028-02-29",
  },
  {
    id: 5,
    licenseNumber: "0540117",
    name: "Dietrich Landscape & Irrigation",
    classification: "C-27 Landscaping",
    status: "SUSPENDED",
    address: { street: "2 Skiles Walks", city: "Roscoeview", state: "KN", zipcode: "33263" },
    issued: "2007-11-05",
    expires: "2025-11-30",
  },
  {
    id: 6,
    licenseNumber: "0498022",
    name: "Runolfsdottir Concrete Works",
    classification: "C-8 Concrete",
    status: "ACTIVE",
    address: { street: "731 Norberto Crossing", city: "South Christy", state: "KN", zipcode: "23505-1337" },
    issued: "2016-07-19",
    expires: "2027-07-31",
  },
  {
    id: 7,
    licenseNumber: "0433901",
    name: "Reichert Sheet Metal Corp.",
    classification: "C-43 Sheet Metal",
    status: "ACTIVE",
    address: { street: "3 Rex Trail", city: "Howemouth", state: "KN", zipcode: "58804-1099" },
    issued: "1985-01-08",
    expires: "2026-01-31",
  },
  {
    id: 8,
    licenseNumber: "0388744",
    name: "Rohan HVAC Services",
    classification: "C-20 HVAC",
    status: "REVOKED",
    address: { street: "81 Ellsworth Summit", city: "Aliyaview", state: "KN", zipcode: "45169" },
    issued: "1999-10-22",
    expires: "2014-10-31",
  },
  {
    id: 9,
    licenseNumber: "0301256",
    name: "Keebler Painting & Decorating",
    classification: "C-33 Painting",
    status: "ACTIVE",
    address: { street: "283 Kulas Light", city: "Bartholomebury", state: "KN", zipcode: "76495-3109" },
    issued: "2020-03-16",
    expires: "2026-03-31",
  },
  {
    id: 10,
    licenseNumber: "0250908",
    name: "Bernhard Fire Protection LLC",
    classification: "C-16 Fire Protection",
    status: "ACTIVE",
    address: { street: "1 Hilll Ridge", city: "Lebsackbury", state: "KN", zipcode: "31428-2261" },
    issued: "1994-05-03",
    expires: "2027-05-31",
  },
];
