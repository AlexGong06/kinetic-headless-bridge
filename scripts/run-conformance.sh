#!/usr/bin/env bash
#
# Run Kinetic's own bridge-adapter conformance suite against this service.
#
#   ./scripts/run-conformance.sh
#
# What it does, in order:
#   0. Reads the credentials and structure out of Kinetic's own
#      bridge-config-json.yml, so the probe, the service and the tests cannot
#      disagree about them
#   1. Starts the Node service on :3000 and proves it both accepts the right
#      password and refuses a wrong one
#   2. Runs Kinetic's UNMODIFIED generic-rest adapter + UNMODIFIED
#      GenericRestTest_JSON inside their Docker/Maven builder
#   3. Prints the per-test verdict from the surefire report, plus where the
#      records actually came from
#   4. Stops the service
#
# Everything it produces lands in ./evidence/ so it survives a reboot.
#
# THIS SCRIPT MEANS EXACTLY ONE THING: Kinetic's contract holds, against live
# extraction. It is not the place for internal invariants. The fixture/fallback
# parity check lives in scripts/check-parity.ts and the failure-mode suite in
# scripts/test-failure-modes.ts, deliberately separate -- a green here that also
# meant "and our error taxonomy is fine" would be a verdict nobody could quote.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ADAPTER_DIR="$REPO_ROOT/../reference/peripherals-utilities/bridge-adapters/kinetic-bridgehub-adapter-generic-rest"
BRIDGE_CONFIG="$ADAPTER_DIR/src/test/resources/bridge-config-json.yml"
EVIDENCE="$REPO_ROOT/evidence"
PORT="${PORT:-3000}"

mkdir -p "$EVIDENCE"

if [ ! -d "$ADAPTER_DIR" ]; then
  echo "ERROR: adapter not found at $ADAPTER_DIR" >&2
  echo "Clone it first:" >&2
  echo "  git clone --depth 1 https://github.com/kineticdata/peripherals-utilities.git reference/peripherals-utilities" >&2
  exit 1
fi

# ------------------------------------------------- 0. credentials, from ONE place
#
# The credentials the ADAPTER will send come out of Kinetic's own test config,
# and this matters more than it looks.
#
# This script used to hardcode `kinetic:bridge-demo` in its health-check curl
# while the service read BRIDGE_USER/BRIDGE_PASS from the environment. Set the
# env vars to anything else and the probe still passed -- it was asserting that
# the hardcoded pair worked, not that the pair the tests would send worked -- and
# then all sixteen tests 401'd. That is a FALSE GREEN in the health check of the
# thing whose entire job is to be trustworthy, and we hit it once.
#
# The fix is not "hardcode it somewhere better". It is to read the pair the tests
# will actually present, and then to CHECK that the service accepts exactly that
# pair before running anything.
read_yaml_value() {
  # Deliberately not a YAML parser. This file has a fixed, two-level shape that
  # Kinetic's own harness reads with the same assumption; anything cleverer would
  # be a dependency, and a real parser would not have caught the bug this fixes.
  sed -n -E "s/^[[:space:]]+$1:[[:space:]]*\"?([^\"]*)\"?[[:space:]]*$/\1/p" "$BRIDGE_CONFIG" | head -1
}

if [ ! -f "$BRIDGE_CONFIG" ]; then
  echo "ERROR: bridge config not found at $BRIDGE_CONFIG" >&2
  exit 1
fi

# What the adapter will send. Not overridable -- it is a fact about the config.
ADAPTER_USER="$(read_yaml_value Username)"
ADAPTER_PASS="$(read_yaml_value Password)"
CONFIG_STRUCTURE="$(read_yaml_value Structure)"

if [ -z "$ADAPTER_USER" ] || [ -z "$ADAPTER_PASS" ] || [ -z "$CONFIG_STRUCTURE" ]; then
  echo "ERROR: could not read Username/Password/Structure from $BRIDGE_CONFIG" >&2
  echo "       Username='$ADAPTER_USER' Password='${ADAPTER_PASS:+<set>}' Structure='$CONFIG_STRUCTURE'" >&2
  echo "       Refusing to probe with guessed credentials -- that is how the false green happened." >&2
  exit 1
fi

# What the SERVICE will expect. Defaults to the same values, so the normal case
# cannot drift. The override exists for one reason: the README's "break it on
# purpose" experiment (BRIDGE_PASS=wrong ./scripts/run-conformance.sh), which
# demonstrates that the conformance suite cannot tell a wrong password from a
# wrong structure because the adapter discards the response body. Deriving both
# sides from the YAML with no override would have quietly deleted that
# experiment -- a fix that removes the demonstration of the problem it fixes.
BRIDGE_USER="${BRIDGE_USER:-$ADAPTER_USER}"
BRIDGE_PASS="${BRIDGE_PASS:-$ADAPTER_PASS}"
export BRIDGE_USER BRIDGE_PASS

echo "==> $(basename "$BRIDGE_CONFIG"): adapter sends '$ADAPTER_USER', structure '$CONFIG_STRUCTURE'"

# ---------------------------------------------------------------- 1. service
#
# Refuse to start on top of something else.
#
# A leftover service from a previous run keeps its own file descriptor on
# evidence/audit.log with its own write offset. The `>` below truncates the file,
# the old process writes at its old offset, and the result is an audit log
# NUL-padded at the front by a process nobody is watching -- evidence corrupted
# by a ghost. Worse, a stale service could hold :$PORT and answer the entire
# suite, producing a green verdict for code that is not the code in the working
# tree. Both are cheap to rule out and expensive to debug.
if lsof -ti:"$PORT" >/dev/null 2>&1; then
  echo "ERROR: something is already listening on :$PORT." >&2
  echo "       Refusing to run: the suite might be talking to it instead of to this build." >&2
  echo "       Find it with:  lsof -ti:$PORT" >&2
  exit 1
fi
STALE="$(pgrep -f "src/server.ts" 2>/dev/null || true)"
if [ -n "$STALE" ]; then
  echo "ERROR: another src/server.ts is running (pid(s): $(echo "$STALE" | tr '\n' ' '))." >&2
  echo "       It still holds evidence/audit.log open and will corrupt this run's evidence." >&2
  echo "       Stop it first:  kill $(echo "$STALE" | tr '\n' ' ')" >&2
  exit 1
fi

echo "==> starting kinetic-headless-bridge on :$PORT"
# BRIDGE_FALLBACK is deliberately NOT set. It defaults to off, so an extraction
# failure fails the request rather than quietly serving fixture data -- which
# means a green verdict below is a statement about live extraction and not just
# about this service's ability to echo a hardcoded array.
node "$REPO_ROOT/src/server.ts" > "$EVIDENCE/audit.log" 2> "$EVIDENCE/service.log" &
SERVICE_PID=$!
cleanup() {
  echo "==> stopping service (pid $SERVICE_PID)"
  kill "$SERVICE_PID" 2>/dev/null || true
}
trap cleanup EXIT

# Wait for the port to answer rather than sleeping a fixed amount.
#
# Since M2 this probe does double duty: the first request to the structure is
# what launches Chromium and runs the first extraction, so by the time the Maven
# container starts the browser is already warm. Without it, Kinetic's first
# assertion would be the one paying for process spawn.
for _ in $(seq 1 30); do
  if curl -fsS -o /dev/null -u "$BRIDGE_USER:$BRIDGE_PASS" \
       "http://localhost:$PORT$CONFIG_STRUCTURE" 2>/dev/null; then
    break
  fi
  sleep 0.2
done

if ! curl -fsS -o /dev/null -u "$BRIDGE_USER:$BRIDGE_PASS" \
     "http://localhost:$PORT$CONFIG_STRUCTURE" 2>/dev/null; then
  echo "ERROR: service never came up (or rejected its own configured credentials)." >&2
  echo "       See $EVIDENCE/service.log" >&2
  exit 1
fi

# THE PROBE THAT ACTUALLY MATTERS: not "does the service answer" but "does it
# answer the credentials the ADAPTER will present". Those were the same question
# right up until the day they weren't, which is the whole story of the false
# green this section exists to prevent.
#
# A mismatch is reported and the run continues rather than aborting, because a
# deliberate mismatch is a documented experiment (see the README). Continuing is
# fine; continuing SILENTLY was the bug.
ADAPTER_PROBE="$(curl -s -o /dev/null -w '%{http_code}' -u "$ADAPTER_USER:$ADAPTER_PASS" \
  "http://localhost:$PORT$CONFIG_STRUCTURE" 2>/dev/null || true)"
if [ "$ADAPTER_PROBE" != "200" ]; then
  echo "*** WARNING: the credentials in $(basename "$BRIDGE_CONFIG") get HTTP $ADAPTER_PROBE" >&2
  echo "***          from this service, not 200. Every test that needs data will fail." >&2
  echo "***          service expects user '$BRIDGE_USER'; adapter will send '$ADAPTER_USER'." >&2
  echo "***          If that is deliberate, expect RED below. If not, unset BRIDGE_PASS." >&2
fi

# And the negative half. "The right credentials work" and "the wrong credentials
# are refused" are two different claims, and a service that answered 200 to
# everything would satisfy the first while being unauthenticated.
BAD_PROBE="$(curl -s -o /dev/null -w '%{http_code}' \
  -u "$BRIDGE_USER:definitely-not-the-password" \
  "http://localhost:$PORT$CONFIG_STRUCTURE" 2>/dev/null || true)"
if [ "$BAD_PROBE" != "401" ]; then
  echo "ERROR: a bad password got HTTP $BAD_PROBE, expected 401." >&2
  echo "       Auth is not being enforced; a green suite would mean nothing." >&2
  exit 1
fi
echo "==> probes: adapter credentials -> $ADAPTER_PROBE (want 200), bad password -> $BAD_PROBE (want 401)"

# ---------------------------------------------------------------- 2. build image if needed
cd "$ADAPTER_DIR"
IMAGE=kineticdata/bridgehub-adapter-generic-rest-builder:latest
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "==> building Kinetic's Maven builder image (first run only, ~2 min)"
  docker build -f Dockerfile.builder -t "$IMAGE" . || exit 1
fi

# ---------------------------------------------------------------- 3. run tests
# -Dtest=... is REQUIRED. Kinetic's default build runs only
# GenericRestQualificationParserTest, because the other four test classes have a
# suffix after "Test" and so miss surefire's default **/*Test.java include.
#
# host.docker.internal is REQUIRED. The tests execute inside the container, so
# "localhost" there means the container, not your machine.
echo "==> running Kinetic's conformance suite against the service"
docker run --rm -v "$PWD":/project -w=/project "$IMAGE" \
  -Dtest=GenericRestTest_JSON -DfailIfNoTests=false \
  > "$EVIDENCE/maven.log" 2>&1
echo "    (full maven output: evidence/maven.log)"

# ---------------------------------------------------------------- 4. verdict
# NOTE: do NOT trust "BUILD SUCCESS". pom.xml:145 sets
# <testFailureIgnore>true</testFailureIgnore>, so Maven reports success even
# when tests fail. The surefire report is the only real verdict.
cp -f target/surefire-reports/*GenericRestTest_JSON*.xml "$EVIDENCE/" 2>/dev/null || true
cp -f target/surefire-reports/*GenericRestTest_JSON*.txt "$EVIDENCE/" 2>/dev/null || true

echo
echo "======================= VERDICT ======================="
python3 - "$EVIDENCE" <<'PY'
import glob, json, sys, xml.etree.ElementTree as ET
evidence = sys.argv[1]
files = sorted(glob.glob(f"{evidence}/*GenericRestTest_JSON*.xml"))
if not files:
    print("NO SUREFIRE REPORT FOUND -- the tests did not run.")
    sys.exit(1)
root = ET.parse(files[0]).getroot()
for tc in root.findall("testcase"):
    status = "PASS"
    if tc.find("skipped") is not None: status = "SKIP"
    if tc.find("failure") is not None: status = "FAIL"
    if tc.find("error")   is not None: status = "ERR "
    print(f"  [{status}] {tc.get('name')}")
print()
print(f"  tests={root.get('tests')}  failures={root.get('failures')} "
      f"errors={root.get('errors')}  skipped={root.get('skipped')}")
ok = root.get('failures') == '0' and root.get('errors') == '0'

# PROVENANCE. A green suite says the contract holds; it does not by itself say
# the records came from a browser. If any response had been served from the
# fallback fixture, the tests would still pass -- against data nobody extracted.
# That is the specific shape of false green this project exists to argue against,
# so it is checked here rather than left to whoever remembers to grep the log.
origins, masked, unreadable = {}, 0, 0
try:
    with open(f"{evidence}/audit.log", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip("\x00 \t\r\n")
            if not line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                # Never let a malformed line take the whole verdict down with it --
                # a crash here loses the test results too. Count it and say so:
                # evidence you cannot parse is not evidence, and silently skipping
                # would leave provenance looking cleaner than it is.
                unreadable += 1
                continue
            origin = entry.get("origin")
            if origin:
                origins[origin] = origins.get(origin, 0) + 1
            if origin == "fixture-fallback":
                masked += 1
except FileNotFoundError:
    pass
print()
print("  provenance: " + (
    ", ".join(f"{k}={v}" for k, v in sorted(origins.items())) or "no data responses recorded"))
if unreadable:
    print(f"  *** {unreadable} unparseable line(s) in audit.log -- usually a second service")
    print("  *** process writing to the same file. Provenance below cannot be trusted.")
    ok = False
if masked:
    print(f"  *** {masked} response(s) served from the fallback fixture, not the browser.")
    print("  *** The contract may hold, but this run does not demonstrate live extraction.")
    ok = False
if not origins.get("browser"):
    # The positive assertion, not just the absence of a bad one. A green verdict
    # is meant to say "live extraction works"; without at least one response
    # sourced from a fresh browser run, it says something weaker.
    print("  *** no response was served from a fresh browser run.")
    ok = False

print()
print("  RESULT: GREEN" if ok else "  RESULT: RED")
sys.exit(0 if ok else 1)
PY
VERDICT=$?
echo "======================================================="
echo
echo "Requests Kinetic's adapter made to your service:"
echo "  evidence/audit.log"
exit $VERDICT
