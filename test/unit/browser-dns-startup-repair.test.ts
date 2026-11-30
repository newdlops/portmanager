import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import {
  browserDnsDriftSignature,
  decideBrowserDnsStartupRepair,
  describeBrowserDnsDrift,
  type BrowserDnsDriftReason,
} from "../../src/core/networks/browser-dns-drift";

/*
 * Runs the real startup repair and install-offer methods from
 * network-service.ts against counted fakes, without activating VS Code.
 */

const SOURCE_PATH = path.resolve(__dirname, "../../../src/extension/network-service.ts");
const ATTEMPT_KEY = "attempt-key";
const BOOT_TIME_SECONDS = 1_795_940_361;

function transpileServiceParts(members: readonly string[], helpers: readonly string[], tail: string): string {
  const source = fs.readFileSync(SOURCE_PATH, "utf8");
  const ast = ts.createSourceFile("network-service.ts", source, ts.ScriptTarget.ES2022, true);
  const service = ast.statements.find(
    (node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "PortManagerNetworkService",
  );
  assert.ok(service);
  const memberText = members.map((name) => {
    const member = service.members.find((node) => node.name?.getText(ast) === name);
    assert.ok(member, name);
    return member.getText(ast);
  });
  const helperText = helpers.map((name) => {
    const helper = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.ok(helper, name);
    return helper.getText(ast);
  });
  return ts.transpileModule(`class Runner { ${memberText.join("\n")} }\n${helperText.join("\n")}\n${tail}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function extractService<T>(
  members: readonly string[],
  helpers: readonly string[],
  globals: Record<string, unknown>,
): new () => T {
  return vm.runInNewContext(transpileServiceParts(members, helpers, "Runner;"), globals) as new () => T;
}

function extractHelper<T>(name: string, globals: Record<string, unknown> = {}): T {
  return vm.runInNewContext(transpileServiceParts([], [name], `${name};`), globals) as T;
}

/** A restart removed both aliases while their hosts and resolver rows survived. */
const RESTART_DRIFT: readonly BrowserDnsDriftReason[] = [
  { kind: "loopbackAliasMissing", hostname: "alpha", address: "127.120.1.2" },
  { kind: "loopbackAliasMissing", hostname: "beta", address: "127.121.3.4" },
];

interface RepairRunner {
  browserDnsStartupRepairState: string;
  ownsControlPlaneLease: boolean;
  repairBrowserDnsDriftAtStartup(): Promise<void>;
}

function startupRepairHarness(
  options: {
    readonly drift?: readonly BrowserDnsDriftReason[];
    readonly previouslyConfigured?: boolean;
    readonly owner?: boolean;
    readonly lastAttempt?: unknown;
    readonly installError?: unknown;
    readonly warningSelection?: string;
    readonly loseOwnershipDuringProbe?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const warnings: { readonly message: string; readonly actions: readonly string[] }[] = [];
  const commands: string[] = [];
  const statusBar: string[] = [];
  const stored = new Map<string, unknown>(options.lastAttempt === undefined ? [] : [[ATTEMPT_KEY, options.lastAttempt]]);
  const Service = extractService<RepairRunner>(
    ["browserDnsStartupRepairState", "repairBrowserDnsDriftAtStartup", "showBrowserDnsStartupRepairWarning"],
    ["isAdministratorPromptDeclined"],
    {
      // Errors thrown by the fakes come from this realm; `instanceof Error`
      // inside the extracted code must recognize them as it does in production.
      Error,
      process: { platform: "darwin" },
      decideBrowserDnsStartupRepair,
      describeBrowserDnsDrift,
      hasBrowserDnsSetupEvidence: () => options.previouslyConfigured ?? true,
      readBootTimeSeconds: () => BOOT_TIME_SECONDS,
      devLog: () => undefined,
      BROWSER_DNS_STARTUP_REPAIR_ATTEMPT_KEY: ATTEMPT_KEY,
      vscode: {
        window: {
          setStatusBarMessage: (text: string) => {
            statusBar.push(text);
          },
          showWarningMessage: async (message: string, ...actions: string[]) => {
            calls.push("warning");
            warnings.push({ message, actions });
            return options.warningSelection;
          },
        },
        commands: {
          executeCommand: async (command: string) => {
            commands.push(command);
          },
        },
      },
    },
  );
  const service = Object.assign(new Service(), {
    ownsControlPlaneLease: options.owner ?? true,
    registry: { getSnapshot: () => ({ networks: [{ id: "network-alpha", name: "alpha" }] }) },
    buildBrowserDnsRecordsForCurrentSettings: () => [
      { hostname: "alpha", address: "127.120.1.2" },
      { hostname: "beta", address: "127.121.3.4" },
    ],
    detectBrowserDnsPrivilegedDrift: async () => {
      calls.push("detect");
      if (options.loseOwnershipDuringProbe === true) {
        service.ownsControlPlaneLease = false;
      }
      return options.drift ?? RESTART_DRIFT;
    },
    context: {
      globalState: {
        get: (key: string) => stored.get(key),
        update: async (key: string, value: unknown) => {
          calls.push("record");
          stored.set(key, value);
        },
      },
    },
    installBrowserDnsResolvers: async (input: { readonly triggerDescription?: string }) => {
      calls.push(`install:${input.triggerDescription}`);
      if (options.installError !== undefined) {
        throw options.installError;
      }
      return { installedCount: 2, records: [{}, {}] };
    },
    maybeOfferBrowserDnsResolverInstall: () => {
      calls.push("offer");
    },
  });
  return { service, calls, warnings, commands, statusBar, stored };
}

test("startup opens the administrator prompt once to restore aliases a restart removed", async () => {
  const { service, calls, statusBar, stored, warnings } = startupRepairHarness();
  assert.equal(service.browserDnsStartupRepairState, "pending");

  await service.repairBrowserDnsDriftAtStartup();

  // The attempt is durable before the prompt opens, so a reload while the
  // prompt is up cannot open a second one for the same boot.
  assert.deepEqual(calls, ["detect", "record", "install:Local DNS state changed since it was last approved", "offer"]);
  assert.deepEqual(stored.get(ATTEMPT_KEY), {
    bootTimeSeconds: BOOT_TIME_SECONDS,
    signature: browserDnsDriftSignature(RESTART_DRIFT),
  });
  assert.deepEqual(statusBar, ["Port Manager restored Local DNS for 2/2 browser aliases."]);
  assert.deepEqual(warnings, []);
  assert.equal(service.browserDnsStartupRepairState, "idle");
});

test("a cancelled startup prompt becomes a warning with a repair action, not a second prompt", async () => {
  const cancelled = Object.assign(new Error("Command failed: osascript -e …\nexecution error: User canceled. (-128)"), {
    code: 1,
  });
  const { service, calls, warnings, commands } = startupRepairHarness({
    installError: cancelled,
    warningSelection: "Repair Local DNS",
  });

  await service.repairBrowserDnsDriftAtStartup();
  await nextTurn();

  assert.deepEqual(calls, ["detect", "record", "install:Local DNS state changed since it was last approved", "warning"]);
  assert.equal(warnings.length, 1);
  assert.equal(
    warnings[0].message,
    'Port Manager Local DNS still needs administrator approval: macOS removed 2 loopback aliases from lo0, as it does at every restart. Browser aliases such as "alpha" cannot connect until it is repaired.',
  );
  assert.deepEqual(warnings[0].actions, ["Repair Local DNS"]);
  // The warning replaces the cached-status offer for this drift.
  assert.equal(service.browserDnsStartupRepairState, "handled");
  assert.deepEqual(commands, ["portManager.repairLocalDns"]);

  // A window reload in the same boot reads the recorded attempt and leaves
  // the choice to the notification instead of reopening the prompt.
  const reload = startupRepairHarness({ lastAttempt: { bootTimeSeconds: BOOT_TIME_SECONDS + 2, signature: browserDnsDriftSignature(RESTART_DRIFT) } });
  await reload.service.repairBrowserDnsDriftAtStartup();
  assert.deepEqual(reload.calls, ["detect", "offer"]);
  assert.equal(reload.service.browserDnsStartupRepairState, "idle");
});

test("an unanswered prompt also counts as declined, while a real failure quotes its error", async () => {
  const timedOut = Object.assign(new Error("Command failed: osascript"), { killed: true, signal: "SIGTERM" });
  const unanswered = startupRepairHarness({ installError: timedOut });
  await unanswered.service.repairBrowserDnsDriftAtStartup();
  assert.match(unanswered.warnings[0]?.message ?? "", /still needs administrator approval/);

  const failed = startupRepairHarness({ installError: new Error("The Port Manager Local DNS responder did not report ready after synchronization.") });
  await failed.service.repairBrowserDnsDriftAtStartup();
  assert.equal(
    failed.warnings[0]?.message,
    "Port Manager could not restore Local DNS: The Port Manager Local DNS responder did not report ready after synchronization.",
  );
  assert.equal(failed.service.browserDnsStartupRepairState, "handled");
});

test("startup leaves first-time setup and healthy machines to the notification path", async () => {
  const firstSetup = startupRepairHarness({ previouslyConfigured: false });
  await firstSetup.service.repairBrowserDnsDriftAtStartup();
  assert.deepEqual(firstSetup.calls, ["detect", "offer"]);
  assert.equal(firstSetup.stored.has(ATTEMPT_KEY), false);

  const healthy = startupRepairHarness({ drift: [] });
  await healthy.service.repairBrowserDnsDriftAtStartup();
  assert.deepEqual(healthy.calls, ["detect", "offer"]);
  assert.equal(healthy.service.browserDnsStartupRepairState, "idle");
});

test("only the window that still owns the control plane may open the startup prompt", async () => {
  const nonOwner = startupRepairHarness({ owner: false });
  await nonOwner.service.repairBrowserDnsDriftAtStartup();
  assert.deepEqual(nonOwner.calls, ["offer"]);

  // Ownership moved to another window while lo0 was being probed.
  const demoted = startupRepairHarness({ loseOwnershipDuringProbe: true });
  await demoted.service.repairBrowserDnsDriftAtStartup();
  assert.deepEqual(demoted.calls, ["detect", "offer"]);
  assert.equal(demoted.stored.has(ATTEMPT_KEY), false);
});

test("administrator prompt cancellation is recognized from osascript's error", () => {
  const isAdministratorPromptDeclined = extractHelper<(error: unknown) => boolean>("isAdministratorPromptDeclined");

  assert.equal(isAdministratorPromptDeclined(new Error("execution error: User canceled. (-128)")), true);
  assert.equal(isAdministratorPromptDeclined({ message: "Command failed", stderr: "0:153: execution error: User cancelled. (-128)\n" }), true);
  assert.equal(isAdministratorPromptDeclined({ killed: true, message: "Command failed" }), true);
  assert.equal(isAdministratorPromptDeclined(new Error("ifconfig: ioctl (SIOCAIFADDR): File exists")), false);
  assert.equal(isAdministratorPromptDeclined("User canceled. (-128)"), false);
  assert.equal(isAdministratorPromptDeclined(undefined), false);
});

interface OfferRunner {
  browserDnsStartupRepairState: string;
  maybeOfferBrowserDnsResolverInstall(): void;
}

interface OfferRecordLike {
  readonly hostname: string;
  readonly address: string;
  readonly configured: boolean;
  readonly resolverConfigured: boolean;
  readonly loopbackAliasConfigured: boolean;
  readonly hostsConfigured: boolean;
  readonly tlsConfigured: boolean;
  readonly tlsStatusDetail?: string;
}

function offerStatus(records: readonly OfferRecordLike[], dnsRunning = true) {
  return {
    supported: true,
    dnsRunning,
    dnsPort: 53153,
    records,
    installedCount: records.filter((record) => record.configured).length,
    missingCount: records.filter((record) => !record.configured).length,
    tlsStaleCount: 0,
    tlsTrustState: "trusted",
  };
}

function aliasRecord(overrides: Partial<OfferRecordLike> = {}): OfferRecordLike {
  return {
    hostname: "alpha",
    address: "127.120.1.2",
    configured: true,
    resolverConfigured: true,
    loopbackAliasConfigured: true,
    hostsConfigured: true,
    tlsConfigured: true,
    ...overrides,
  };
}

function offerHarness(
  options: {
    readonly owner?: boolean;
    readonly state?: string;
    readonly fresh?: boolean;
    readonly previouslyConfigured?: boolean;
    readonly status?: ReturnType<typeof offerStatus>;
  } = {},
) {
  const toasts: { readonly message: string; readonly actions: readonly string[] }[] = [];
  let warmCalls = 0;
  let clearCalls = 0;
  const Service = extractService<OfferRunner>(
    ["maybeOfferBrowserDnsResolverInstall"],
    ["buildBrowserDnsInstallOfferMessage"],
    {
      process: { platform: "darwin" },
      browserDnsOfferInputsFresh: () => options.fresh ?? true,
      hasBrowserDnsSetupEvidence: () => options.previouslyConfigured ?? true,
      BROWSER_DNS_INSTALL_OFFER_SIGNATURE_KEY: "offer-key",
      vscode: {
        window: {
          showInformationMessage: (message: string, ...actions: string[]) => {
            toasts.push({ message, actions });
            return new Promise(() => undefined);
          },
        },
      },
    },
  );
  const service = Object.assign(new Service(), {
    ownsControlPlaneLease: options.owner ?? true,
    browserDnsStartupRepairState: options.state ?? "idle",
    browserDnsInstallOfferSignature: undefined,
    warmBrowserDnsAliasStatus: () => {
      warmCalls += 1;
    },
    getBrowserDnsResolverStatus: () =>
      options.status ?? offerStatus([aliasRecord({ configured: false, loopbackAliasConfigured: false })]),
    clearBrowserDnsInstallOfferSignature: () => {
      clearCalls += 1;
    },
    context: { globalState: { get: () => undefined } },
  });
  return { service, toasts, counts: () => ({ warmCalls, clearCalls }) };
}

test("the install offer waits for the startup repair and appears only in the owner window", () => {
  for (const state of ["pending", "running"]) {
    const { service, toasts, counts } = offerHarness({ state });
    service.maybeOfferBrowserDnsResolverInstall();
    assert.deepEqual(toasts, [], state);
    assert.deepEqual(counts(), { warmCalls: 0, clearCalls: 0 }, state);
  }

  const nonOwner = offerHarness({ owner: false });
  nonOwner.service.maybeOfferBrowserDnsResolverInstall();
  assert.deepEqual(nonOwner.toasts, []);
});

test("an empty lo0 cache or pending Keychain check refreshes instead of offering setup", () => {
  const { service, toasts, counts } = offerHarness({ fresh: false });

  service.maybeOfferBrowserDnsResolverInstall();

  assert.deepEqual(toasts, []);
  assert.deepEqual(counts(), { warmCalls: 1, clearCalls: 0 });
});

test("the install offer names the layer that failed", () => {
  const restarted = offerHarness();
  restarted.service.maybeOfferBrowserDnsResolverInstall();
  assert.deepEqual(restarted.toasts, [
    {
      message:
        'macOS removed Port Manager loopback aliases, as it does at every restart, so browser aliases such as "alpha" cannot connect until Local DNS is repaired.',
      actions: ["Repair Local DNS"],
    },
  ]);

  const hostsMissing = offerHarness({ status: offerStatus([aliasRecord({ configured: false, hostsConfigured: false })]) });
  hostsMissing.service.maybeOfferBrowserDnsResolverInstall();
  assert.equal(
    hostsMissing.toasts[0]?.message,
    'Browser aliases such as "alpha" are missing from /etc/hosts or /etc/resolver, so their names do not resolve until Local DNS is repaired.',
  );

  // A new network lacks its rows and its lo0 alias; that is not a restart.
  const newNetwork = offerHarness({
    status: offerStatus([
      aliasRecord({ hostname: "omega", configured: false, hostsConfigured: false, resolverConfigured: false, loopbackAliasConfigured: false }),
    ]),
  });
  newNetwork.service.maybeOfferBrowserDnsResolverInstall();
  assert.match(newNetwork.toasts[0]?.message ?? "", /^Browser aliases such as "omega" are missing from \/etc\/hosts/);

  const firstSetup = offerHarness({ previouslyConfigured: false });
  firstSetup.service.maybeOfferBrowserDnsResolverInstall();
  assert.deepEqual(firstSetup.toasts, [
    { message: "Port Manager browser aliases need one-time macOS DNS and dev TLS setup.", actions: ["Install Browser DNS"] },
  ]);
});

test("a startup warning silences the offer until every alias is healthy again", () => {
  const warned = offerHarness({ state: "handled" });
  warned.service.maybeOfferBrowserDnsResolverInstall();
  assert.deepEqual(warned.toasts, []);
  assert.equal(warned.service.browserDnsStartupRepairState, "handled");

  const recovered = offerHarness({ state: "handled", status: offerStatus([aliasRecord()]) });
  recovered.service.maybeOfferBrowserDnsResolverInstall();
  assert.deepEqual(recovered.toasts, []);
  assert.equal(recovered.service.browserDnsStartupRepairState, "idle");
  assert.deepEqual(recovered.counts(), { warmCalls: 0, clearCalls: 1 });
});
