/**
 * Decides whether browser DNS needs an administrator-privileged rewrite.
 *
 * Every alias maps a network hostname to a loopback address derived from the
 * network id, so the address only moves when the mapping itself changes (a new
 * or renamed network) or macOS drops the lo0 alias (reboot). The privileged
 * setup script rewrites root-owned state: lo0 aliases, `/etc/resolver`, the
 * owned `/etc/hosts` block, and the dev TLS material. This policy compares that
 * state, observed freshly by the platform layer, with the expected mapping and
 * reports only genuine drift.
 *
 * Deliberately NOT drift, because none of them is fixed by a root rewrite:
 * - Keychain trust (`checking`/`untrusted`): lives in the user's login keychain.
 * - A certificate inside its renewal window but still valid.
 * - An lo0 probe that failed: unknown is not missing.
 * - Daemon DNS table, resolver answers, or proxy listeners: user-owned layers.
 *
 * This module is pure so the escalation rule stays testable without macOS.
 */

/** Freshly observed root-owned state for one browser alias. */
export interface BrowserDnsAliasObservation {
  readonly hostname: string;
  /** Loopback address the alias must resolve to; stable for the network's lifetime. */
  readonly expectedAddress: string;
  /**
   * lo0 addresses from a fresh `ifconfig lo0`. `undefined` means the probe
   * failed, which must never be read as "every alias is missing".
   */
  readonly loopbackAliases: ReadonlySet<string> | undefined;
  /** `/etc/resolver` entries for the hostname and the secure suffix target the Port Manager DNS port. */
  readonly resolverConfigured: boolean;
  /** Addresses of every `/etc/hosts` row that lists this hostname. */
  readonly hostsAddresses: readonly string[];
  /** Addresses of rows inside the Port Manager-owned hosts block for this hostname. */
  readonly ownedHostsAddresses: readonly string[];
  /** Dev TLS leaf material; only root can reissue it. */
  readonly tls: {
    /** Certificate, key, and hostname marker are installed and readable. */
    readonly available: boolean;
    readonly coversHostname: boolean;
    readonly expired: boolean;
  };
}

export type BrowserDnsDriftReason =
  | {
      /** The owned hosts block still maps the hostname to a previous address. */
      readonly kind: "addressChanged";
      readonly hostname: string;
      readonly previousAddresses: readonly string[];
      readonly address: string;
    }
  | { readonly kind: "hostsEntryMissing"; readonly hostname: string; readonly address: string }
  | { readonly kind: "resolverMissing"; readonly hostname: string }
  | { readonly kind: "loopbackAliasMissing"; readonly hostname: string; readonly address: string }
  | { readonly kind: "tlsMaterialMissing" }
  | { readonly kind: "tlsHostnameUncovered"; readonly hostname: string }
  | { readonly kind: "tlsExpired" };

/** Lists every piece of root-owned state that disagrees with the alias mapping; empty means no escalation. */
export function detectBrowserDnsDrift(
  observations: readonly BrowserDnsAliasObservation[],
): readonly BrowserDnsDriftReason[] {
  const reasons: BrowserDnsDriftReason[] = [];
  // TLS material is one shared leaf, so its global states are reported once.
  let tlsMaterialReported = false;

  for (const observation of observations) {
    const { hostname, expectedAddress: address } = observation;
    const previousAddresses = [...new Set(observation.ownedHostsAddresses.filter((entry) => entry !== address))];

    if (previousAddresses.length > 0) {
      reasons.push({ kind: "addressChanged", hostname, previousAddresses, address });
    } else if (!observation.hostsAddresses.includes(address)) {
      reasons.push({ kind: "hostsEntryMissing", hostname, address });
    }
    if (!observation.resolverConfigured) {
      reasons.push({ kind: "resolverMissing", hostname });
    }
    if (observation.loopbackAliases !== undefined && !observation.loopbackAliases.has(address)) {
      reasons.push({ kind: "loopbackAliasMissing", hostname, address });
    }

    if (!observation.tls.available) {
      if (!tlsMaterialReported) {
        reasons.push({ kind: "tlsMaterialMissing" });
        tlsMaterialReported = true;
      }
    } else if (observation.tls.expired) {
      if (!tlsMaterialReported) {
        reasons.push({ kind: "tlsExpired" });
        tlsMaterialReported = true;
      }
    } else if (!observation.tls.coversHostname) {
      reasons.push({ kind: "tlsHostnameUncovered", hostname });
    }
  }

  return reasons;
}

/**
 * One clause for the administrator prompt and the dev log, naming what moved
 * (`browser alias "alpha" moved from 127.9.9.9 to 127.1.2.3`). Returns
 * `undefined` when there is no drift. The first three clauses are spelled out
 * so the macOS prompt stays readable.
 *
 * A restart removes every lo0 alias at once while their hosts and resolver
 * rows survive, so several such aliases collapse into one counted clause
 * instead of filling the prompt with one address after another. An alias
 * whose rows are missing too was never installed (a new network), so it keeps
 * its own clause rather than being blamed on a restart.
 */
export function describeBrowserDnsDrift(reasons: readonly BrowserDnsDriftReason[]): string | undefined {
  if (reasons.length === 0) {
    return undefined;
  }

  const hostnamesWithRowDrift = new Set(
    reasons.flatMap((reason) =>
      reason.kind === "addressChanged" || reason.kind === "hostsEntryMissing" || reason.kind === "resolverMissing"
        ? [reason.hostname]
        : [],
    ),
  );
  const removedAliases = reasons.filter(
    (reason) => reason.kind === "loopbackAliasMissing" && !hostnamesWithRowDrift.has(reason.hostname),
  );
  const allClauses =
    removedAliases.length > 1
      ? reasons.flatMap((reason) => {
          if (!removedAliases.includes(reason)) {
            return [describeReason(reason)];
          }
          return reason === removedAliases[0]
            ? [`macOS removed ${removedAliases.length} loopback aliases from lo0, as it does at every restart`]
            : [];
        })
      : reasons.map(describeReason);
  const clauses = allClauses.slice(0, 3);
  const remaining = allClauses.length - clauses.length;
  return remaining > 0 ? `${clauses.join(", ")} and ${remaining} more change${remaining === 1 ? "" : "s"}` : clauses.join(", ");
}

/**
 * Stable key for one set of drift reasons, independent of reason order. The
 * startup repair stores it so a cancelled prompt is not reopened for the same
 * drift during the same boot.
 */
export function browserDnsDriftSignature(reasons: readonly BrowserDnsDriftReason[]): string {
  return [...new Set(reasons.map(driftReasonKey))].sort().join("|");
}

/** One automatic administrator prompt per drift per boot, kept in VS Code global state. */
export interface BrowserDnsStartupRepairAttempt {
  /** Boot instant in epoch seconds; a restart starts a new prompt budget. */
  readonly bootTimeSeconds: number;
  /** `browserDnsDriftSignature` of the drift that prompt tried to repair. */
  readonly signature: string;
}

export type BrowserDnsStartupRepairDecision =
  /** Root-owned state matches every alias, so there is nothing to repair. */
  | { readonly kind: "none" }
  /**
   * Leave the administrator prompt to an explicit user action. `firstSetup`:
   * this Mac never completed the setup, so opening a password prompt at
   * startup would install something nobody asked for. `alreadyAttempted`: this
   * boot already opened the prompt for the same drift and it was cancelled or
   * failed, so reopening it would turn every window reload into a prompt.
   */
  | { readonly kind: "offer"; readonly reason: "firstSetup" | "alreadyAttempted" }
  /** Open the administrator prompt now; the caller records `attempt` before it opens. */
  | { readonly kind: "prompt"; readonly attempt: BrowserDnsStartupRepairAttempt };

/**
 * The boot instant is derived from the wall clock minus uptime, so a clock
 * step after boot moves it by seconds. Two different boots are always further
 * apart than this, because a session plus a restart takes longer.
 */
export const BROWSER_DNS_STARTUP_REPAIR_BOOT_TOLERANCE_SECONDS = 30;

/**
 * Decides whether VS Code startup may open the administrator prompt by itself.
 *
 * The prompt opens only to restore state an administrator already approved on
 * this Mac and macOS has since lost, typically the lo0 aliases every restart
 * removes while `/etc/hosts` and `/etc/resolver` survive. `drift` must come
 * from fresh reads, where a failed lo0 probe yields no alias reasons.
 * `lastAttempt` is read from storage and validated here, so a malformed value
 * counts as no previous attempt.
 */
export function decideBrowserDnsStartupRepair(input: {
  readonly drift: readonly BrowserDnsDriftReason[];
  /** An owned hosts row, the `.pm` resolver, or TLS material survives an earlier approval. */
  readonly previouslyConfigured: boolean;
  readonly bootTimeSeconds: number;
  readonly lastAttempt: unknown;
}): BrowserDnsStartupRepairDecision {
  if (input.drift.length === 0) {
    return { kind: "none" };
  }
  if (!input.previouslyConfigured) {
    return { kind: "offer", reason: "firstSetup" };
  }

  const signature = browserDnsDriftSignature(input.drift);
  const lastAttempt = parseStartupRepairAttempt(input.lastAttempt);
  if (
    lastAttempt !== undefined &&
    lastAttempt.signature === signature &&
    Math.abs(lastAttempt.bootTimeSeconds - input.bootTimeSeconds) <= BROWSER_DNS_STARTUP_REPAIR_BOOT_TOLERANCE_SECONDS
  ) {
    return { kind: "offer", reason: "alreadyAttempted" };
  }

  return { kind: "prompt", attempt: { bootTimeSeconds: input.bootTimeSeconds, signature } };
}

function parseStartupRepairAttempt(value: unknown): BrowserDnsStartupRepairAttempt | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const { bootTimeSeconds, signature } = value as Partial<Record<keyof BrowserDnsStartupRepairAttempt, unknown>>;
  return typeof bootTimeSeconds === "number" && Number.isFinite(bootTimeSeconds) && typeof signature === "string"
    ? { bootTimeSeconds, signature }
    : undefined;
}

function driftReasonKey(reason: BrowserDnsDriftReason): string {
  switch (reason.kind) {
    case "addressChanged":
    case "hostsEntryMissing":
      return `${reason.kind}:${reason.hostname}:${reason.address}`;
    case "resolverMissing":
    case "tlsHostnameUncovered":
      return `${reason.kind}:${reason.hostname}`;
    case "loopbackAliasMissing":
      return `${reason.kind}:${reason.address}`;
    case "tlsMaterialMissing":
    case "tlsExpired":
      return reason.kind;
  }
}

function describeReason(reason: BrowserDnsDriftReason): string {
  switch (reason.kind) {
    case "addressChanged":
      return `browser alias "${reason.hostname}" moved from ${reason.previousAddresses.join("/")} to ${reason.address}`;
    case "hostsEntryMissing":
      return `browser alias "${reason.hostname}" (${reason.address}) is missing from /etc/hosts`;
    case "resolverMissing":
      return `the macOS resolver for "${reason.hostname}" is missing`;
    case "loopbackAliasMissing":
      return `loopback alias ${reason.address} for "${reason.hostname}" is missing from lo0`;
    case "tlsMaterialMissing":
      return "the dev TLS certificate is not installed";
    case "tlsHostnameUncovered":
      return `the dev TLS certificate does not cover "${reason.hostname}"`;
    case "tlsExpired":
      return "the dev TLS certificate expired";
  }
}
