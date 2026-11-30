import assert from "node:assert/strict";
import test from "node:test";
import {
  BROWSER_DNS_STARTUP_REPAIR_BOOT_TOLERANCE_SECONDS,
  browserDnsDriftSignature,
  decideBrowserDnsStartupRepair,
  describeBrowserDnsDrift,
  detectBrowserDnsDrift,
  type BrowserDnsAliasObservation,
  type BrowserDnsDriftReason,
} from "../../src/core/networks/browser-dns-drift";

/** A fully current alias: every root-owned piece matches the expected address. */
function currentAlias(overrides: Partial<BrowserDnsAliasObservation> = {}): BrowserDnsAliasObservation {
  return {
    hostname: "alpha",
    expectedAddress: "127.120.1.2",
    loopbackAliases: new Set(["127.0.0.1", "127.120.1.2"]),
    resolverConfigured: true,
    hostsAddresses: ["127.120.1.2"],
    ownedHostsAddresses: ["127.120.1.2"],
    tls: { available: true, coversHostname: true, expired: false },
    ...overrides,
  };
}

test("an unchanged alias mapping never asks for administrator privileges", () => {
  // Keychain trust (`checking` after its cache lapses) and the certificate's
  // renewal window are not inputs at all: neither is fixed by a root rewrite.
  assert.deepEqual(detectBrowserDnsDrift([currentAlias(), currentAlias({ hostname: "beta", expectedAddress: "127.121.3.4", loopbackAliases: new Set(["127.120.1.2", "127.121.3.4"]), hostsAddresses: ["127.121.3.4"], ownedHostsAddresses: ["127.121.3.4"] })]), []);
  assert.equal(describeBrowserDnsDrift([]), undefined);
});

test("a failed lo0 probe is unknown, not a missing alias", () => {
  assert.deepEqual(detectBrowserDnsDrift([currentAlias({ loopbackAliases: undefined })]), []);
});

test("hosts still mapping the alias to its previous address is the address-changed case", () => {
  const drift = detectBrowserDnsDrift([
    currentAlias({ hostsAddresses: ["127.99.9.9"], ownedHostsAddresses: ["127.99.9.9"] }),
  ]);

  assert.deepEqual(drift, [
    { kind: "addressChanged", hostname: "alpha", previousAddresses: ["127.99.9.9"], address: "127.120.1.2" },
  ]);
  assert.equal(describeBrowserDnsDrift(drift), 'browser alias "alpha" moved from 127.99.9.9 to 127.120.1.2');
});

test("a stale owned row is drift even when another hosts line has the right address", () => {
  assert.deepEqual(
    detectBrowserDnsDrift([
      currentAlias({ hostsAddresses: ["127.120.1.2", "127.99.9.9"], ownedHostsAddresses: ["127.99.9.9"] }),
    ]).map((reason) => reason.kind),
    ["addressChanged"],
  );
});

test("root-owned pieces that are truly absent are drift", () => {
  const drift = detectBrowserDnsDrift([
    currentAlias({
      loopbackAliases: new Set(["127.0.0.1"]),
      resolverConfigured: false,
      hostsAddresses: [],
      ownedHostsAddresses: [],
      tls: { available: true, coversHostname: false, expired: false },
    }),
  ]);

  assert.deepEqual(
    drift.map((reason) => reason.kind),
    ["hostsEntryMissing", "resolverMissing", "loopbackAliasMissing", "tlsHostnameUncovered"],
  );
  assert.equal(
    describeBrowserDnsDrift(drift),
    'browser alias "alpha" (127.120.1.2) is missing from /etc/hosts, the macOS resolver for "alpha" is missing, loopback alias 127.120.1.2 for "alpha" is missing from lo0 and 1 more change',
  );
});

test("shared TLS material problems are reported once, and expiry outranks coverage", () => {
  const missing = { available: false, coversHostname: false, expired: false };
  assert.deepEqual(
    detectBrowserDnsDrift([currentAlias({ tls: missing }), currentAlias({ hostname: "beta", tls: missing })]).map(
      (reason) => reason.kind,
    ),
    ["tlsMaterialMissing"],
  );

  const expired = { available: true, coversHostname: false, expired: true };
  assert.deepEqual(
    detectBrowserDnsDrift([currentAlias({ tls: expired }), currentAlias({ hostname: "beta", tls: expired })]).map(
      (reason) => reason.kind,
    ),
    ["tlsExpired"],
  );
});

/** What a restart leaves behind: hosts and resolver rows survive, every lo0 alias is gone. */
function restartedAliases(): readonly BrowserDnsDriftReason[] {
  return detectBrowserDnsDrift([
    currentAlias({ loopbackAliases: new Set(["127.0.0.1"]) }),
    currentAlias({
      hostname: "beta",
      expectedAddress: "127.121.3.4",
      loopbackAliases: new Set(["127.0.0.1"]),
      hostsAddresses: ["127.121.3.4"],
      ownedHostsAddresses: ["127.121.3.4"],
    }),
    currentAlias({
      hostname: "gamma",
      expectedAddress: "127.122.5.6",
      loopbackAliases: new Set(["127.0.0.1"]),
      hostsAddresses: ["127.122.5.6"],
      ownedHostsAddresses: ["127.122.5.6"],
    }),
  ]);
}

test("aliases a restart removed are summarized as one clause for the administrator prompt", () => {
  const drift = restartedAliases();

  assert.deepEqual(
    drift.map((reason) => reason.kind),
    ["loopbackAliasMissing", "loopbackAliasMissing", "loopbackAliasMissing"],
  );
  assert.equal(describeBrowserDnsDrift(drift), "macOS removed 3 loopback aliases from lo0, as it does at every restart");

  // Other reasons keep their own clauses around the collapsed alias clause.
  const mixed: BrowserDnsDriftReason[] = [
    { kind: "hostsEntryMissing", hostname: "delta", address: "127.123.7.8" },
    ...drift,
    { kind: "tlsExpired" },
  ];
  assert.equal(
    describeBrowserDnsDrift(mixed),
    'browser alias "delta" (127.123.7.8) is missing from /etc/hosts, macOS removed 3 loopback aliases from lo0, as it does at every restart, the dev TLS certificate expired',
  );
});

test("aliases of networks that were never installed are not blamed on a restart", () => {
  // Two new networks: no hosts row, no resolver, no lo0 alias yet.
  const drift = detectBrowserDnsDrift([
    currentAlias({ hostname: "delta", expectedAddress: "127.123.7.8", loopbackAliases: new Set(["127.0.0.1"]), resolverConfigured: false, hostsAddresses: [], ownedHostsAddresses: [] }),
    currentAlias({ hostname: "omega", expectedAddress: "127.124.9.1", loopbackAliases: new Set(["127.0.0.1"]), resolverConfigured: false, hostsAddresses: [], ownedHostsAddresses: [] }),
  ]);

  const description = describeBrowserDnsDrift(drift) ?? "";
  assert.doesNotMatch(description, /restart/);
  assert.equal(
    description,
    'browser alias "delta" (127.123.7.8) is missing from /etc/hosts, the macOS resolver for "delta" is missing, loopback alias 127.123.7.8 for "delta" is missing from lo0 and 3 more changes',
  );
});

test("the drift signature ignores reason order and duplicates", () => {
  const drift = restartedAliases();

  assert.equal(browserDnsDriftSignature([...drift].reverse()), browserDnsDriftSignature(drift));
  assert.equal(browserDnsDriftSignature([...drift, ...drift]), browserDnsDriftSignature(drift));
  assert.notEqual(browserDnsDriftSignature(drift.slice(1)), browserDnsDriftSignature(drift));
  assert.equal(browserDnsDriftSignature([]), "");
});

test("startup prompts only to restore state an earlier approval left behind", () => {
  const drift = restartedAliases();
  const bootTimeSeconds = 1_795_940_361;

  assert.deepEqual(
    decideBrowserDnsStartupRepair({ drift: [], previouslyConfigured: true, bootTimeSeconds, lastAttempt: undefined }),
    { kind: "none" },
  );
  // A Mac that never approved the setup keeps the opt-in notification.
  assert.deepEqual(
    decideBrowserDnsStartupRepair({ drift, previouslyConfigured: false, bootTimeSeconds, lastAttempt: undefined }),
    { kind: "offer", reason: "firstSetup" },
  );
  assert.deepEqual(
    decideBrowserDnsStartupRepair({ drift, previouslyConfigured: true, bootTimeSeconds, lastAttempt: undefined }),
    { kind: "prompt", attempt: { bootTimeSeconds, signature: browserDnsDriftSignature(drift) } },
  );
});

test("a startup prompt opens once per drift per boot", () => {
  const drift = restartedAliases();
  const bootTimeSeconds = 1_795_940_361;
  const attempt = { bootTimeSeconds, signature: browserDnsDriftSignature(drift) };
  const decide = (lastAttempt: unknown, currentBoot = bootTimeSeconds, currentDrift = drift) =>
    decideBrowserDnsStartupRepair({ drift: currentDrift, previouslyConfigured: true, bootTimeSeconds: currentBoot, lastAttempt });

  // A cancelled prompt is not reopened by a window reload in the same boot,
  // even when the clock-derived boot instant moved by a few seconds.
  assert.deepEqual(decide(attempt), { kind: "offer", reason: "alreadyAttempted" });
  assert.deepEqual(decide(attempt, bootTimeSeconds + BROWSER_DNS_STARTUP_REPAIR_BOOT_TOLERANCE_SECONDS), {
    kind: "offer",
    reason: "alreadyAttempted",
  });

  // The next restart, or a different drift, gets its own prompt.
  const nextBoot = bootTimeSeconds + BROWSER_DNS_STARTUP_REPAIR_BOOT_TOLERANCE_SECONDS + 1;
  assert.deepEqual(decide(attempt, nextBoot), {
    kind: "prompt",
    attempt: { bootTimeSeconds: nextBoot, signature: attempt.signature },
  });
  assert.equal(decide(attempt, bootTimeSeconds, drift.slice(1)).kind, "prompt");

  // Storage is untrusted input; a malformed record counts as no attempt.
  for (const malformed of [null, "attempt", { bootTimeSeconds: "1", signature: attempt.signature }, { bootTimeSeconds }]) {
    assert.equal(decide(malformed).kind, "prompt");
  }
});
