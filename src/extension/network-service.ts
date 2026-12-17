import { execFile } from "node:child_process";
import { createHash, randomUUID, type X509Certificate } from "node:crypto";
import * as syncFs from "node:fs";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import * as vscode from "vscode";
import {
  BrowserDnsSyncCoordinator,
  type BrowserDnsSyncBatch,
  type RejectedResolution,
} from "./browser-dns-sync-coordinator";
import { getAgentSocketPath } from "../agent/agent-socket";
import {
  getDefaultHostAccessBindingsPath,
  getDefaultRouteTablePath,
  getLegacyDefaultRouteTablePath,
  getRouteTablePathForGatewayClaimPort,
  getRouteTablePathForNetwork,
  routeTableRefreshMarginMs,
  ROUTE_TABLE_TTL_SECONDS_ENV,
  ROUTE_TABLE_TTL_MS,
} from "../agent/route-table";
import {
  readContainerEventsWatchEnabled,
  readContainerRuntimeSettings,
  readHostDefaultNetworkSetting,
  readPortManagerSettings,
  writeHostDefaultNetworkSetting,
} from "../config/vscode-settings";
import {
  LogicalNetworkRegistry,
  terminalAttachmentsShareIdentity,
  type LogicalNetworkRegistryState,
} from "../core/networks/logical-network-registry";
import {
  decideBrowserDnsStartupRepair,
  describeBrowserDnsDrift,
  detectBrowserDnsDrift,
  type BrowserDnsDriftReason,
} from "../core/networks/browser-dns-drift";
import {
  HOST_DEFAULT_NETWORK_NONE,
  resolveHostDefaultNetwork,
  selectHostDefaultGatewayExposure,
} from "../core/networks/host-default-gateway";
import { LocalDnsRecoveryWithoutPrivilegesError } from "../shared/errors";
import {
  ACTUAL_LOOPBACK_HOST_ENV,
  allocateNetworkIdWithUniqueAddresses,
  browserLoopbackAddressForNetwork,
  GLOBAL_LOGICAL_NETWORK_ID,
  hostLocalGatewayLoopbackAddressForNetwork,
  loopbackAddressForNetwork,
  NETWORK_IS_GLOBAL_ENV,
  NETWORK_LOOPBACK_HOST_ENV,
  resolveTerminalLoopbackAddressRoutingMode,
  usesLoopbackAddressOnlyRouting,
} from "../core/networks/loopback-address";
import { GuardedRoutePolicyCache, selectNonNetworkOwnerRoute } from "../core/networks/logical-route-selection";
import { pruneComposePublishedPorts } from "../core/networks/compose-service-pruning";
import {
  ROUTER_NON_NETWORK_VERDICT,
  RouterVerdictCache,
} from "../core/networks/router-verdict-cache";
import { resolveProcessTreeNetworkLabel } from "../core/process-network-labels";
import { SimpleEventEmitter } from "../shared/events";
import { readPortManagerPackageVersion } from "../shared/package-version";
import { defaultProxyNetworkResources } from "../platform/ports/proxy-network-resources";
import {
  ContainerNetworkRuntimeAdapter,
  type ContainerRuntimeTarget,
  runContainerCommand,
} from "../platform/network/container-runtime";
import { browserDnsPort, normalizeBrowserDnsHostname } from "../platform/network/browser-dns-server";
import { verifyBrowserDnsAliasesResolve } from "../platform/network/browser-dns-verifier";
import { GeneratedRouteTableWatcher, readGeneratedRouteTableRoutes } from "../platform/network/generated-route-table-reader";
import {
  CONTAINER_ALIAS_SERVICE_PREFIX,
  mergeComposeContainerMappingLineage,
} from "../platform/network/compose-container-mappings";
import { ComposePublishMutator } from "../platform/network/compose-publish-mutator";
import {
  ContainerServiceDiscoveryAdapter,
  type ContainerServiceDiscoverySession,
} from "../platform/network/container-service-discovery";
import {
  BROWSER_TLS_CA_CERT_PATH,
  BROWSER_TLS_CA_KEY_PATH,
  BROWSER_TLS_CA_OPENSSL_CONFIG_LINES,
  BROWSER_TLS_DIRECTORY,
  BROWSER_TLS_HOSTNAMES_MARKER_PATH,
  BROWSER_TLS_RENEW_WINDOW_MS,
  BROWSER_TLS_RENEW_WINDOW_SECONDS,
  BROWSER_TLS_SERVER_CERT_PATH,
  BROWSER_TLS_SERVER_KEY_PATH,
  BROWSER_TLS_SERVER_OPENSSL_CONFIG_HEADER_LINES,
} from "../platform/network/browser-tls-assets";
import {
  browserTlsCertificateCoversHostname,
  parseBrowserTlsCertificate,
} from "../platform/network/browser-tls-certificate";
import {
  invalidateBrowserTlsTrustStatus,
  readCachedBrowserTlsTrustStatus,
  refreshBrowserTlsTrustStatus,
  type BrowserTlsTrustStatus,
} from "../platform/network/browser-tls-trust";
import { ContainerEventsWatcher, type ContainerRuntimeChange } from "../platform/network/container-events-watcher";
import { SharedLogicalNetworkStateStore } from "../platform/network/shared-network-state-store";
import {
  BrowserNetworkProxyManager,
  browserNetworkProxyEndpointId,
  browserNetworkProxyFallbackPort,
  formatBrowserNetworkProxyUrl,
  type ActiveBrowserNetworkProxyEndpoint,
  type BrowserNetworkProxyEndpoint,
  type BrowserNetworkProxyTarget,
  type BrowserNetworkProxyTlsCredentials,
} from "../platform/ports/browser-network-proxy";
import { HostPortProxyManager, type HostPortProxyTarget } from "../platform/ports/host-port-proxy";
import {
  LogicalPortRouterManager,
  type LogicalPortRouterConnection,
  type LogicalPortRouterTarget,
} from "../platform/ports/logical-port-router";
import { NodeTcpConnectionProcessResolver } from "../platform/ports/tcp-connection-process-resolver";
import { ProcessTrackerManager } from "../platform/process/process-tracker-manager";
import {
  getPersistentNativeHookLibraryPath,
  preparePersistentNativeHookLibrary,
} from "../platform/process/native-executable";
import { devLog, devLogEnabled } from "../platform/dev-log";
import { resolveNetworkBrowserTargetUrl, selectTerminalNetworkFallback, type NetworkBrowserTarget } from "../platform/browser-terminal-links";
import {
  buildProcessTreeContext,
  NodeProcessTableProvider,
  type ProcessTableRow,
} from "../platform/process/node-process-table";
import { getProcessLookupHelperRelativePath, NativeProcessLookupProvider } from "../platform/process/native-process-lookup";
import { MacosNetworkRuntime, writePrivateAtomic, type NetworkShellLaunch, type NetworkRuntimeRoute } from "../platform/process/macos-network-runtime";
import { getAgentControllerTokenPath } from "../agent/agent-authorization";
import { buildNodeRuntimeEnvironment } from "../platform/process/node-runtime";
import { NetworkTerminalControl, type NetworkTerminalControlDescriptor } from "../platform/process/network-terminal-control";
import { buildNetworkTerminalClientCommand, runHostMenuCommand } from "../platform/process/network-terminal-client";
import { NodeProcessEnvironmentProvider } from "../platform/process/node-process-environment";
import { NodeTerminalCandidateProvider } from "../platform/process/node-terminal-candidate-provider";
import { ELECTRON_RUN_AS_NODE } from "../platform/process/node-runtime";
import type {
  AgentBrowserDnsSyncResult,
  AgentDaemonStatus,
  AgentSnapshot,
  BrowserDnsResolverStatus,
  ComposeAttachment,
  ComposeContainerMutationMapping,
  ComposePortMutationMode,
  ComposePortMutationState,
  ComposePublishedPort,
  ComposeVolumeMutationMapping,
  ControlPlaneStatus,
  ContainerServiceCandidate,
  DisposableLike,
  HostAccessBinding,
  HostPortExposure,
  ListeningPort,
  ManagedProcess,
  LogicalNetwork,
  LogicalPortRoute,
  NetworkRuntimeDescriptor,
  NetworkRuntimeKind,
  HostDefaultNetworkSelection,
  NetworkSnapshot,
  PortManagerSettings,
  RegisteredProcessInput,
  TerminalAttachment,
  TerminalCandidate,
  TerminalCandidateProvider,
  TerminalWindow,
  VscodeWindowTerminalBinding,
} from "../shared/types";
import type { WorkspacePathMapping } from "../shared/workspace-path";
import {
  applyTerminalHookEnvironment,
  AGENT_REQUIRED_ENV,
  DOCKER_SHIM_PATH_ENV,
  ESCAPED_SERVER_RESPAWN_ENV,
  EXPERIMENTAL_ROUTE_OWNERSHIP_MODE_ENV,
  getAsdfShimLauncherRelativePath,
  ensureNetworkEnvFileScaffold,
  buildAgentNetworkTokenShellExport,
  getHookLibraryRelativePath,
  getRuntimeCommandShimRelativePath,
  NETWORK_DNS_ALIAS_ENV,
  prepareRuntimeShimLauncherDirectory,
  buildRuntimeShimPath,
  prepareShellEnvRestoreScript,
  RUNTIME_SHIM_DIRECTORY_ENV,
  shouldInjectTerminalHook,
  TERMINAL_RUNTIME_SHIM_READY_CHECK_NAMES,
} from "./terminal-hook-environment";
import {
  inferContainerMappingsFromComposeRoutingFiles,
  serializeComposeProjectRoutingRows,
  splitGeneratedComposeRoutingFiles,
  type ComposeProjectRoutingRow,
} from "./compose-project-routing";
import {
  continueWhenDaemonLifecycleReady,
  convergeDaemonLifecycle,
  daemonIncarnationKey,
  type DaemonLifecycleConvergenceResult,
  type DaemonLifecyclePort,
} from "./daemon-lifecycle";
import type { PortManagerProcessService } from "./process-service";

const NETWORK_STATE_KEY = "portManager.logicalNetworkState.v1";
const BINDING_PRESETS_KEY = "portManager.bindingPresets.v1";
const VSCODE_WINDOW_TERMINAL_BINDING_KEY = "portManager.vscodeWindowTerminalBinding.v1";
// Keep the existing storage key so upgrades preserve the one-off offer throttle.
const BROWSER_DNS_INSTALL_OFFER_SIGNATURE_KEY = "portManager.browserDnsAutoInstallSignature.v1";
// Boot and drift of the last administrator prompt VS Code startup opened by itself.
const BROWSER_DNS_STARTUP_REPAIR_ATTEMPT_KEY = "portManager.browserDnsStartupRepairAttempt.v1";
const COMPOSE_PROJECT_ROUTING_FILE_NAME = "compose-project-routing.tsv";
const COMPOSE_PROJECT_ROUTING_FILE_PREFIX = "compose-project-routing-";
const COMPOSE_PROJECT_ROUTING_COMPOSE_SEPARATOR = ".compose-";
const TERMINAL_ATTACHMENT_MARKER_DIRECTORY_NAME = "terminal-attachments";
const TERMINAL_HOOK_SCRIPT_DIRECTORY_NAME = "terminal-hook-scripts";
const TERMINAL_NETWORK_SELECTION_FILE_NAME = "terminal-networks.tsv";
const RUNTIME_SHIM_DIRECTORY_NAME = "runtime-shims";
const MANUAL_TERMINAL_ATTACHMENT_ID_PREFIX = "manual-terminal:";
const PROCESS_TERMINAL_ATTACHMENT_ID_PREFIX = "process-terminal:";
const VSCODE_WINDOW_PROCESS_ATTACHMENT_ID_PREFIX = "vscode-window-process:";
const ROUTING_SIGNAL_REFRESH_INTERVAL_MS = 10_000;
// Idle backoff bounds for the routing signal loop. Quiet ticks stretch the
// interval so an untouched workspace stops rescanning terminals and Docker
// every 10 seconds; any routing activity snaps back to the fast interval.
const ROUTING_SIGNAL_REFRESH_MAX_INTERVAL_MS = 60_000;
// When compose attachments exist but the container-event stream is unavailable,
// polling stays the only change detector, so idle backoff is capped tighter.
const ROUTING_SIGNAL_REFRESH_DEGRADED_MAX_INTERVAL_MS = 30_000;
// Native docker shims fail closed when a scoped compose TSV's mtime is older
// than the route-table TTL (15s). Freshness touches are decoupled from the
// heavy reconcile loop so idle backoff cannot expire live compose routing.
const COMPOSE_ROUTING_FRESHNESS_INTERVAL_MS = 10_000;
const BACKGROUND_CONTAINER_REFRESH_INTERVAL_MS = 60_000;
// Healthy lifecycle streams carry changes immediately; full scans only repair missed events.
const EVENT_DRIVEN_CONTAINER_REFRESH_INTERVAL_MS = 300_000;
const BACKGROUND_CONTAINER_REFRESH_LOCK_STALE_MS = 120_000;
const BACKGROUND_CONTAINER_REFRESH_STAMP_PATH = buildBackgroundContainerRefreshControlPath("stamp");
const BACKGROUND_CONTAINER_REFRESH_LOCK_PATH = buildBackgroundContainerRefreshControlPath("lock");
const COMPOSE_PROJECT_ROUTING_WRITE_LOCK_WAIT_MS = 10_000;
const COMPOSE_PROJECT_ROUTING_WRITE_LOCK_STALE_MS = 30_000;
// Owner lease must outlive the routing refresh interval; otherwise multiple
// VS Code windows can take turns stealing router ownership between renewals.
const LOGICAL_ROUTER_OWNER_LEASE_MS = 120_000;
const LOGICAL_ROUTER_OWNER_LOCK_STALE_MS = 30_000;
const LOGICAL_ROUTER_OWNER_PATH = buildLogicalRouterOwnerControlPath("owner");
const LOGICAL_ROUTER_OWNER_LOCK_PATH = buildLogicalRouterOwnerControlPath("lock");
const BROWSER_NETWORK_PROXY_OWNER_LEASE_MS = 120_000;
const BROWSER_NETWORK_PROXY_OWNER_LOCK_STALE_MS = 30_000;
const BROWSER_NETWORK_PROXY_OWNER_PATH = buildBrowserNetworkProxyOwnerControlPath("owner");
const BROWSER_NETWORK_PROXY_OWNER_LOCK_PATH = buildBrowserNetworkProxyOwnerControlPath("lock");
const BROWSER_DNS_HOSTS_BLOCK_BEGIN = "# Port Manager browser DNS hosts begin";
const BROWSER_DNS_HOSTS_BLOCK_END = "# Port Manager browser DNS hosts end";
const BROWSER_SECURE_DNS_SUFFIX = "pm";
const BROWSER_LEGACY_SECURE_DNS_SUFFIXES = ["portmanager.test"] as const;
const HOST_LOCAL_GATEWAY_PF_ANCHOR = "com.newdlops.portmanager.host-local";
const HOST_LOCAL_GATEWAY_PF_ANCHOR_PATH = `/etc/pf.anchors/${HOST_LOCAL_GATEWAY_PF_ANCHOR}`;
const HOST_LOCAL_GATEWAY_PF_RDR_ANCHOR_LINE = `rdr-anchor "${HOST_LOCAL_GATEWAY_PF_ANCHOR}"`;
const HOST_LOCAL_GATEWAY_PF_LOAD_ANCHOR_LINE = `load anchor "${HOST_LOCAL_GATEWAY_PF_ANCHOR}" from "${HOST_LOCAL_GATEWAY_PF_ANCHOR_PATH}"`;
const HOST_LOCAL_GATEWAY_PF_LEGACY_ANCHOR_LINE = `anchor "${HOST_LOCAL_GATEWAY_PF_ANCHOR}"`;
const HOST_LOCAL_GATEWAY_PF_MARKER = "# Port Manager host-local gateway redirect";
// The control-plane owner is the only VS Code extension host allowed to run
// automatic Docker/terminal discovery, generated-file repair, and hook env
// collection refresh. Other windows stay read-only unless the user triggers an
// explicit command in that window.
const CONTROL_PLANE_OWNER_LEASE_MS = 120_000;
const CONTROL_PLANE_OWNER_LOCK_STALE_MS = 30_000;
const CONTROL_PLANE_OWNER_PATH = buildControlPlaneOwnerControlPath("owner");
const CONTROL_PLANE_OWNER_LOCK_PATH = buildControlPlaneOwnerControlPath("lock");
const OWNER_LEASE_HANDOFF_RETRY_DELAY_MS = 1_000;
// Owner lease documents only need rewriting a few times per lease period.
// Rewriting them on every refresh tick makes every other VS Code window's
// lease-file watcher fire, so renewals are throttled well below the lease TTL.
const OWNER_LEASE_RENEW_INTERVAL_MS = 25_000;
// Lease renewal cannot ride the heavy Docker/terminal reconciliation loop: one
// slow pass can exceed the lease TTL and split listeners across VS Code windows.
const OWNER_LEASE_HEARTBEAT_INTERVAL_MS = 10_000;
const DAEMON_RESTART_BACKOFF_MS = 30_000;
const TERMINAL_ATTACHMENT_MARKER_POLL_INTERVAL_MS = 500;
// The marker poll is a fallback for missed file events. Outside a refresh
// burst the native and VS Code watchers carry change detection, so the
// fallback can tick slowly instead of statting the marker directory at 500ms.
const TERMINAL_ATTACHMENT_MARKER_POLL_IDLE_INTERVAL_MS = 2_000;
const TERMINAL_ATTACHMENT_REFRESH_DEBOUNCE_MS = 50;
const TERMINAL_ATTACHMENT_REFRESH_BURST_WINDOW_MS = 2_000;
const TERMINAL_ATTACHMENT_REFRESH_BURST_INTERVAL_MS = 250;
const FORCED_COMPOSE_RECONCILE_COALESCE_MS = 750;
// While the container daemon is unreachable, forced override regeneration
// cannot succeed; skipping retries for a short window prevents every refresh
// tick from spawning doomed docker/compose commands for each attachment.
const DOCKER_DAEMON_UNAVAILABLE_RETRY_BACKOFF_MS = 30_000;
const TERMINAL_NETWORK_SERVICE_ENTRY_SEPARATOR = " || ";
// A live PID's command line is immutable, so hits can outlive many sync
// passes; rows are pruned as soon as the PID leaves the process snapshot.
const BROWSER_PROXY_COMMAND_TEXT_CACHE_TTL_MS = 600_000;
const BROWSER_PROXY_COMMAND_TEXT_MISS_CACHE_TTL_MS = 15_000;
/*
 * Logical port gateway attribution verdicts.
 *
 * Each accepted connection is classified once per client process and cached by
 * (pid, startTime) so a connection storm from the same client does not re-run
 * the native/process lookups. Network verdicts expire faster than non-network
 * ones because a terminal can detach without the pid changing; both are also
 * cleared outright when the attachment set changes (see the registry handler).
 */
const ROUTER_NETWORK_VERDICT_TTL_MS = 10_000;
const ROUTER_NON_NETWORK_VERDICT_TTL_MS = 30_000;
const ROUTER_VERDICT_CACHE_MAX_ENTRIES = 4096;
// How long the resolver waits for a synthesized same-port backend to accept
// before answering optimistically, giving a just-starting dev server parity
// with the in-process hook's connect wait while staying under the router's
// response timeout.
const ROUTER_LATE_BACKEND_PROBE_BUDGET_MS = 1_000;
const ROUTER_LATE_BACKEND_PROBE_INTERVAL_MS = 100;
const ROUTER_LATE_BACKEND_PROBE_CONNECT_TIMEOUT_MS = 200;
// Escaped-server respawn: minimum gap between scans. Respawns are tracked per
// (networkId, port) — never per pid — because a relaunch that fails to hook
// lands on a fresh pid, so a per-pid guard cannot stop a storm. Each logical
// target gets a hard attempt cap with exponential backoff and then gives up, so
// a server that will not become hooked can never cascade across a network.
const ESCAPED_RESPAWN_SCAN_MIN_INTERVAL_MS = 5_000;
const ESCAPED_RESPAWN_MAX_ATTEMPTS = 4;
const ESCAPED_RESPAWN_BACKOFF_BASE_MS = 5_000;
const ESCAPED_RESPAWN_BACKOFF_MAX_MS = 60_000;

/** Outcome of classifying one router client, shared by the network/non-network paths. */
interface RouterClientVerdict {
  readonly networkId?: string;
  readonly processRows: readonly ProcessTableRow[];
  readonly clientCwd?: string;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
// One `ifconfig lo0` answers every alias membership question, so its parsed
// address set is shared by all checks instead of spawning per address.
const LOOPBACK_ALIAS_CACHE_TTL_MS = 5_000;
// Non-interactive alias setup that failed (no sudo ticket) will keep failing;
// retrying it on every proxy sync would spawn a shell every few seconds.
const LOOPBACK_ALIAS_SETUP_RETRY_BACKOFF_MS = 300_000;
// Display reads of the owner lease are watcher-invalidated, so a short TTL
// only bounds staleness when file watching is unavailable.
const CONTROL_PLANE_STATUS_CACHE_TTL_MS = 2_000;
// Container-runtime probing at owner startup is deferred past the extension
// host's activation burst; routing correctness never depends on it.
const OWNER_STARTUP_CONTAINER_PROBE_DELAY_MS = 3_000;
const execFileAsync = promisify(execFile);

export interface BindingPresetSummary {
  /** Stable preset id stored in VS Code global state. */
  readonly id: string;
  /** User-facing preset name. */
  readonly name: string;
  /** Number of host exposure rows captured in the preset. */
  readonly exposureCount: number;
  /** Number of network-to-host access rows captured in the preset. */
  readonly hostAccessCount: number;
  /** ISO timestamp from the latest save. */
  readonly updatedAt: string;
}

export interface TerminalNetworkResetSummary {
  /** Number of discovered terminal windows that received a reset command. */
  readonly terminalCount: number;
  /** Number of persisted attachment rows removed from the logical network state. */
  readonly removedAttachmentCount: number;
}

interface BackgroundRefreshOptions {
  /** True when called from the low-frequency repair loop instead of a user action. */
  readonly background?: boolean;
  /** Refresh live runtime projections immediately; generated override refreshes stay explicit. */
  readonly force?: boolean;
  /** Allows a direct UI action to query terminal apps through platform Automation APIs. */
  readonly allowPlatformAutomation?: boolean;
  /** Limits forced runtime reconciliation to the logical networks that emitted a lifecycle signal. */
  readonly networkIds?: readonly string[];
  /** Internal flag used when one outer Docker refresh already owns the shared lock. */
  readonly sharedRefreshAcquired?: boolean;
  /** Internal flag for marker bursts; keeps the first forced scan immediate but drops rapid repeats. */
  readonly coalesceForce?: boolean;
  /** Reuses a fresh daemon snapshot already obtained by the enclosing repair generation. */
  readonly skipProcessSnapshotRefresh?: boolean;
  /** One refresh generation shares runtime rows between candidates and Compose route projections. */
  readonly discoverySessions?: Map<string, Promise<ContainerServiceDiscoverySession | undefined>>;
}

interface ComposeProjectRoutingWriteOptions {
  /** Rebuild generated Compose overrides before publishing compose routing TSVs. */
  readonly forceComposeOverrideRefresh?: boolean;
  /** Networks whose generated Compose overrides need a forced refresh. */
  readonly networkIds?: readonly string[];
}

interface ComposeOverrideReconcileOptions {
  /** Rewrite readable override YAML instead of trusting the previous contents. */
  readonly force?: boolean;
  /** Keep Docker host publishes on logical ports when the current loopback model requires it. */
  readonly preservePublishedHostPorts?: boolean;
}

interface BrowserNetworkProxySyncOptions {
  /** Allows a user-initiated sync to open the macOS administrator authorization UI. */
  readonly allowAdministratorPrompt?: boolean;
}

interface NetworkDnsRecord {
  readonly networkId: string;
  readonly networkName: string;
  readonly hostname: string;
  readonly secureHostname: string;
  readonly address: string;
}

interface LogicalRouterOwnerDocument {
  /** Extension host process that currently owns localhost logical router children. */
  readonly pid: number;
  /** Best-known UI process PID for direct cross-window focusing. */
  readonly focusPid?: number;
  /** User-facing title recorded by the owner window for worker diagnostics. */
  readonly title?: string;
  /** Workspace or folder URI used as a fallback when OS-level focus cannot find the owner window. */
  readonly workspaceUri?: string;
  /** Lease renewal time; stale leases can be stolen by another active window. */
  readonly updatedAt: string;
  /** Owner-published browser origins for worker windows; ignored unless lease is live. */
  readonly browserProxyEndpoints?: readonly BrowserProxyOwnerEndpoint[];
}

interface BrowserProxyOwnerEndpoint {
  readonly id: string;
  readonly networkId: string;
  readonly logicalPort: number;
  readonly listenPort: number;
  readonly publicHost?: string;
  readonly publicProtocol: "http" | "https";
}

export interface RoutingFileCleanupSummary {
  /** Existing Port Manager routing cache files removed from disk. */
  readonly removedFileCount: number;
  /** Files that could not be removed because the filesystem rejected cleanup. */
  readonly failedFileCount: number;
  /** Generated compose overrides recreated from persisted mutation state. */
  readonly restoredComposeOverrideCount: number;
  /** Live compose endpoint routes registered into the singleton daemon afterward. */
  readonly restoredComposeRouteCount: number;
}

export interface StaleRoutingRepairSummary extends RoutingFileCleanupSummary {
  /** True when the repair path observed a stale daemon before convergence. */
  readonly staleDaemonDetected: boolean;
  /** True when the daemon moved from stale to current during repair. */
  readonly daemonRestarted: boolean;
  /** Marker files removed by terminal-marker reconciliation. */
  readonly removedMarkerCount: number;
  /** Discovered terminal windows scanned while deciding which markers are stale. */
  readonly terminalCount: number;
  /** Active daemon route rows after convergence and refresh. */
  readonly routeCount: number;
}

export interface ComposeAttachmentCopyInput {
  /** Existing compose attachment whose route endpoints should be reused. */
  readonly attachmentId: string;
  /** Destination logical network that should receive the copied endpoints. */
  readonly networkId: string;
  /** Target-worktree working directory used by future Compose lifecycle commands. */
  readonly workingDirectory?: string;
  /** Target-worktree copies of the source Compose files. */
  readonly composeFiles?: readonly string[];
  /** Rebase repository-owned bind mounts into the target worktree. */
  readonly workspacePathMapping?: WorkspacePathMapping;
}

interface FileCleanupSummary {
  /** Existing generated files removed from disk. */
  readonly removedFileCount: number;
  /** Files that could not be removed because the filesystem rejected cleanup. */
  readonly failedFileCount: number;
}

interface RoutingFileRehydrateOptions {
  /** Global-storage cleanup may remove generated Compose override artifacts. */
  readonly forceComposeOverrideRefresh?: boolean;
  /** A checked fresh scan already succeeded before route JSON cleanup began. */
  readonly daemonRoutingAlreadyRepaired?: boolean;
}

export interface VscodeWindowTerminalAttachSummary {
  /** Current VS Code window/workspace binding after attach. */
  readonly binding: VscodeWindowTerminalBinding;
  /** Already-open VS Code terminals that accepted the routing script. */
  readonly injectedTerminalCount: number;
}

export interface VscodeWindowTerminalDetachSummary {
  /** True when a stored VS Code window binding existed and was cleared. */
  readonly removedBinding: boolean;
  /** Already-open VS Code terminals that accepted the detach script. */
  readonly detachedTerminalCount: number;
}

interface BindingPreset {
  readonly id: string;
  readonly name: string;
  readonly exposures: readonly BindingPresetExposure[];
  readonly hostAccessBindings: readonly BindingPresetHostAccess[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface BindingPresetExposure {
  readonly hostAddress: string;
  readonly hostPort: number;
  readonly targetAddress: string;
  readonly targetPort: number;
}

interface BindingPresetHostAccess {
  readonly logicalPort: number;
  readonly hostAddress: string;
  readonly hostPort: number;
}

interface TerminalAttachmentMarker {
  readonly networkId: string;
  readonly terminalSessionId?: string;
  readonly terminalId?: string;
  readonly pid?: number;
  readonly processGroupId?: number;
  readonly attachedAt: string;
  readonly filePath: string;
}

interface TerminalAttachmentMarkerCandidate {
  readonly attachment: TerminalAttachment;
  readonly markerPath: string;
}

interface TerminalAttachmentMarkerStateRow {
  /** Marker file path used as the stable identity across stat polls. */
  readonly filePath: string;
  /** Stat-level signature that changes when the shell rewrites a marker. */
  readonly signature: string;
  /** Network label carried by the marker row, when the row is readable and valid. */
  readonly networkId?: string;
}

interface TerminalAttachmentMarkerState {
  /** Sorted aggregate signature used by the cheap marker poller. */
  readonly signature: string;
  /** Per-file rows retained so the next poll can identify affected networks. */
  readonly rows: readonly TerminalAttachmentMarkerStateRow[];
}

interface BrowserProxyCommandTextCacheEntry {
  /** A reused PID or replacement process row must not inherit an old classification. */
  readonly identity: string;
  /** Cached process argv text used only for browser-entrypoint classification. */
  readonly commandText: string | undefined;
  /** Wall-clock deadline; process command text is cheap to refresh but noisy in bursts. */
  readonly expiresAtMs: number;
}

interface HostLocalGatewayRedirect {
  /** Logical client port that hookless host processes continue to call. */
  readonly port: number;
  /** Selected logical network for host fallback. */
  readonly networkId: string;
  /**
   * Hidden per-network redirect alias the pf rule rewrites packets to. This is
   * deliberately NOT the browser alias: macOS pf mangles replies for every
   * connection to an rdr target coordinate, so a user-visible listener there
   * becomes undialable (SYN_RCVD hangs). A sniffing listener is bound on this
   * address for each redirected port.
   */
  readonly targetAddress: string;
}

/** 
 * Extension-side application service for the Logical Network mode.
 *
 * The service owns VS Code persistence and composes platform adapters, while
 * the registry keeps pure domain state. Runtime behavior is deliberately
 * capability-driven so unsupported attach/isolation paths fail before giving a
 * false impression that a terminal was moved into a network.
 */
export class PortManagerNetworkService implements DisposableLike {
  /** Trusted parents of guarded terminals share the proxy budget and die on disposal. */
  private guardedRuntime: MacosNetworkRuntime | undefined;
  private readonly guardedRoutePolicies = new GuardedRoutePolicyCache();
  /** Async owners must finish before callers can claim that terminal/proxy resources are gone. */
  private disposal: Promise<void> | undefined;
  /** Serialize profile writes so attach/detach cannot overwrite a newer selection. */
  private guardedProfileUpdate: Promise<void> = Promise.resolve();
  private readonly guardedTerminals = new Map<vscode.Terminal, { launch: NetworkShellLaunch; ready: Promise<void> }>();
  private readonly pendingGuardedLaunches = new Map<string, NetworkShellLaunch>();
  private guardedRouteRefresh: Promise<void> | undefined;
  private guardedRouteGeneration = 0;
  private externalTerminalControl: NetworkTerminalControl | undefined;
  private externalTerminalDescriptor: NetworkTerminalControlDescriptor | undefined;
  private readonly externalGuardedLaunches = new Map<string, NetworkShellLaunch>();
  /** Pure domain store for networks, attachments, exposures, and terminal rows. */
  private readonly registry: LogicalNetworkRegistry;

  /** Identities reserved while asynchronous OS creation has not reached the registry. */
  private readonly creatingNetworkIds = new Set<string>();

  /** Cross-window durable state store shared by every VS Code extension host. */
  private readonly sharedNetworkStateStore: SharedLogicalNetworkStateStore;

  /** OS process-table terminal scanner. */
  private readonly terminalCandidateProvider: TerminalCandidateProvider;

  /** Local TCP proxy runtime used for concrete host exposure support. */
  private readonly proxyManager: HostPortProxyManager;

  /** TCP host-gateway listeners behind DNS aliases for non-HTTP network ports. */
  private readonly hostGatewayProxy: HostPortProxyManager;

  /** Synthetic host-gateway exposure ids currently owned by this extension host. */
  private readonly hostGatewayExposureIds = new Set<string>();

  /** Legacy localhost listener router kept only so active listeners can be closed. */
  private readonly logicalPortRouter: LogicalPortRouterManager;

  /** Native process-membership tracker driving env-free source attribution. */
  private readonly processTracker: ProcessTrackerManager;

  /** Development browser entrypoints that isolate cookie jars by network loopback host. */
  private readonly browserNetworkProxy: BrowserNetworkProxyManager;

  /** Resolves accepted TCP connection tuples back to client PIDs. */
  private readonly tcpConnectionProcessResolver: NodeTcpConnectionProcessResolver;

  /** Reads process ancestry so client and listener PIDs can be tied to terminals. */
  private readonly processTableProvider: NodeProcessTableProvider;

  /** Reads inherited Port Manager routing scope from local client processes. */
  private readonly processEnvironmentProvider: NodeProcessEnvironmentProvider;

  /**
   * Browser DNS records live in the daemon (it outlives VS Code windows), so
   * the extension only tracks its last push outcome. The signature dedupes
   * repeat pushes; PID+startedAt detects daemon replacement; the result feeds
   * diagnostics until the next daemon status heartbeat.
   */
  private lastBrowserDnsSyncResult: { readonly result: AgentBrowserDnsSyncResult; readonly atMs: number; readonly daemonIncarnation?: string } | undefined;

  /** Revision-plus-record signature of the last replacement acknowledged by the daemon. */
  private lastBrowserDnsPushSignature: string | undefined;

  /** PID plus daemon start time that accepted the last push, including PID reuse. */
  private lastBrowserDnsPushDaemonIncarnation: string | undefined;

  /** Sole latest-value queue for daemon DNS publication, independent of owner leases. */
  private readonly browserDnsSyncCoordinator: BrowserDnsSyncCoordinator | undefined;

  /** Container runtime adapter that provides actual same-port isolation. */
  private readonly containerRuntime: ContainerNetworkRuntimeAdapter;

  /** Docker/Podman published-port discovery used for UI attach candidates. */
  private readonly containerServiceDiscovery: ContainerServiceDiscoveryAdapter;

  /** Mutates Compose publish rules so attached services release host ports. */
  private readonly composePublishMutator: ComposePublishMutator;

  /** Current VS Code window/workspace default network for newly opened terminals. */
  private vscodeWindowTerminalBinding: VscodeWindowTerminalBinding | undefined;

  /** Serializes compose project map rewrites so shells never observe a partial TSV set. */
  private composeProjectRoutingWriteInFlight: Promise<void> | undefined;

  /** Requests one more compose project map rewrite after the current publish completes. */
  private composeProjectRoutingWriteQueued = false;

  /** Carries force override regeneration across serialized compose routing publishes. */
  private composeProjectRoutingForceOverrideRefreshQueued = false;

  /** True when a queued override refresh must cover every compose attachment. */
  private composeProjectRoutingForceOverrideRefreshAllQueued = false;

  /** Networks whose generated Compose overrides need refresh after the current publish completes. */
  private readonly composeProjectRoutingForceOverrideRefreshNetworkIds = new Set<string>();

  /** Guards live compose endpoint refreshes while Docker is recreating hidden containers. */
  private composeAttachmentReconcileInFlight: Promise<void> | undefined;

  /** Guards Docker/Podman discovery so background ticks do not stack CLI scans. */
  private containerServiceRefreshInFlight: Promise<readonly ContainerServiceCandidate[]> | undefined;

  /** Last Docker/Podman discovery time; background refreshes reuse recent state. */
  private lastContainerServiceRefreshAtMs = 0;

  /** Last compose endpoint reconciliation time; background refreshes reuse recent route rows. */
  private lastComposeAttachmentReconcileAtMs = 0;

  /** Full scans have their own clock so activity in one project cannot starve missed-event repair elsewhere. */
  private lastBackgroundContainerRefreshAtMs = 0;

  /** Holds the shared refresh slot across candidate discovery and route reconciliation. */
  private backgroundContainerRefreshInFlight: Promise<void> | undefined;

  /** Guards background signal refreshes so slow Docker/process-table reads do not overlap. */
  private routingSignalRefreshInFlight: Promise<void> | undefined;

  /** Guards daemon and routing-file convergence so refresh events cannot recurse. */
  private daemonConvergenceInFlight: Promise<boolean> | undefined;

  /** A new extension host must recover once even if an early DNS push already connected the daemon. */
  private initialDaemonRoutingRecoveryPending = true;

  /** Only a completed scan/publication for this exact daemon lifetime is authoritative. */
  private recoveredDaemonIdentity: string | undefined;

  /** Serializes explicit stale-routing repair commands in this extension host. */
  private staleRoutingRepairInFlight: Promise<StaleRoutingRepairSummary> | undefined;

  /** Prevents repair-driven registry events from racing generated-file cleanup. */
  private suppressRoutingRepairSideEffects = false;

  /** Guards localhost router reconciliation so owner handoffs do not overlap in one host. */
  private logicalRouterSyncInFlight: Promise<void> | undefined;

  /** Requests one more router reconciliation after the current sync sees an older snapshot. */
  private logicalRouterSyncQueued = false;

  /** True only after this extension host acquired the cross-window logical router owner lease. */
  private ownsLogicalRouterLease = false;

  /** Invalidates logical-router work that started under a superseded owner lease. */
  private logicalRouterOwnershipGeneration = 0;

  /** Delays one retry after owner release so sockets closing in the old window can settle. */
  private ownerLeaseHandoffRetryTimer: ReturnType<typeof setTimeout> | undefined;

  /** Whether the delayed owner handoff retry should refresh logical routers. */
  private ownerLeaseHandoffRetryLogicalQueued = false;

  /** Whether the delayed owner handoff retry should refresh browser proxies. */
  private ownerLeaseHandoffRetryBrowserQueued = false;

  /** Guards browser proxy reconciliation so process snapshot bursts do not overlap. */
  private browserProxySyncInFlight: Promise<void> | undefined;

  /** Permanently stops queued timer/file reconciliations after extension disposal. */
  private browserProxyDisposed = false;

  /** Requests one more browser proxy reconciliation after the current sync completes. */
  private browserProxySyncQueued = false;

  /** Carries an explicit user gesture across a coalesced browser-proxy sync. */
  private browserProxyAdministratorPromptQueued = false;

  /** True only after this extension host acquired the cross-window browser proxy owner lease. */
  private ownsBrowserNetworkProxyLease = false;

  /** Invalidates browser-proxy work that started under a superseded owner lease. */
  private browserNetworkProxyOwnershipGeneration = 0;

  /** True only while this extension host owns automatic control-plane side effects. */
  private ownsControlPlaneLease = false;

  /** Lightweight lease renewal independent of slow control-plane convergence. */
  private ownerLeaseHeartbeatTimer: ReturnType<typeof setInterval> | undefined;

  /** Disposables that must exist only in the current control-plane owner window. */
  private readonly controlPlaneOwnerDisposables: DisposableLike[] = [];

  /** Guards owner startup so concurrent activation/configuration signals do not duplicate loops. */
  private controlPlaneOwnerStartupInFlight: Promise<boolean> | undefined;

  /** Snapshot object used to build the browser proxy route target index. */
  private browserProxyRouteTargetSnapshot: AgentSnapshot | undefined;

  /** Hot-path index for browser proxy requests; rebuilt when the daemon snapshot object changes. */
  private browserProxyRouteTargetByEndpointId = new Map<string, BrowserNetworkProxyTarget>();

  /** Route-file fallback targets used while the daemon snapshot is stale or incomplete. */
  private browserProxyGeneratedRouteTargetByEndpointId = new Map<string, BrowserNetworkProxyTarget>();
  private browserProxyComposeTargetByEndpointId = new Map<string, BrowserNetworkProxyTarget>();

  /** Host exposures served by the sniffing browser proxy, keyed by their endpoint id. */
  private browserProxyExposureByEndpointId = new Map<string, HostPortExposure>();

  /** Reads argv/env/cwd/ancestry for composing an escaped-server respawn. */
  private readonly nativeProcessLookup: NativeProcessLookupProvider;

  /**
   * Escaped-server respawn convergence guard, keyed by `${networkId}\t${port}`
   * (never pid: a failed relaunch lands on a new pid, so a per-pid guard cannot
   * stop a storm). Bounds attempts per logical target and gives up rather than
   * looping, so a server that will not hook can never cascade across a network.
   */
  private readonly escapedRespawnStateByKey = new Map<
    string,
    { attempts: number; lastAttemptAtMs: number; gaveUp: boolean }
  >();

  /** Throttles the escaped-server scan so bursty snapshots don't re-capture repeatedly. */
  private lastEscapedRespawnScanAtMs = 0;

  /** True after this window explained a refused identity-less localhost connection; reset when the setting changes. */
  private hostDefaultNetworkNoticeShown = false;

  /** Logical port gateway attribution verdicts keyed by client (pid, startTime). */
  private readonly routerVerdictCache = new RouterVerdictCache({
    networkTtlMs: ROUTER_NETWORK_VERDICT_TTL_MS,
    nonNetworkTtlMs: ROUTER_NON_NETWORK_VERDICT_TTL_MS,
    maxEntries: ROUTER_VERDICT_CACHE_MAX_ENTRIES,
  });

  /** Attachment signature that last invalidated the verdict cache. */
  private lastRouterAttachmentSignature = "";

  /** Logical ports for which a gateway bind-claim file is currently published. */
  private readonly gatewayClaimPorts = new Set<number>();

  /** Serializes claim refresh and owner-loss cleanup so the cleanup always wins. */
  private gatewayClaimSyncTail: Promise<void> = Promise.resolve();

  /** Short-lived PID command cache used by browser proxy sync classification. */
  private readonly browserProxyProcessCommandTextCache = new Map<number, BrowserProxyCommandTextCacheEntry>();

  /** Shares cold command lookups across overlapping browser reconciliations. */
  private readonly browserProxyProcessCommandTextInFlight = new Map<
    number, { readonly identity: string; readonly promise: Promise<string | undefined> }
  >();

  /** The browser owner observes fallback files even when a daemon event was missed. */
  private readonly browserProxyRouteTableWatcher: GeneratedRouteTableWatcher;

  /** Guards explicit resolver installation so duplicate UI actions cannot stack prompts. */
  private browserDnsResolverInstallInFlight: Promise<BrowserDnsResolverStatus> | undefined;

  /**
   * Warms the lo0 alias cache without blocking diagnostics renders. The promise
   * is instance-scoped so repeated tree reads join one refresh and publish one
   * follow-up UI change when the async ifconfig probe completes.
   */
  private browserDnsAliasStatusRefreshInFlight: Promise<void> | undefined;

  /** Last missing-resolver signature already offered through non-privileged UI. */
  private browserDnsInstallOfferSignature: string | undefined;

  /**
   * Orders the cached-status install offer after the startup repair, so one
   * drift never produces both a notification and an administrator prompt.
   * `pending`: this window has not run the startup repair as owner yet.
   * `running`: the repair is reading drift or waiting on the prompt.
   * `handled`: the repair already showed its own warning for the current drift;
   * the offer stays quiet until a fresh evaluation finds every alias healthy.
   */
  private browserDnsStartupRepairState: "pending" | "running" | "handled" | "idle" = "pending";

  /** Last host-local redirect signature offered during this extension-host lifetime. */
  private hostLocalGatewayRedirectInstallSignature: string | undefined;

  /** Retry gate set when compose regeneration fails because the container daemon is down. */
  private dockerDaemonUnavailableUntilMs = 0;

  /** Guards privileged pf updates so route refresh bursts cannot stack admin prompts. */
  private hostLocalGatewayRedirectInstallInFlight: Promise<void> | undefined;

  /** Serializes terminal picker rewrites so stale snapshots cannot win the last write. */
  private terminalNetworkSelectionWriteInFlight: Promise<void> | undefined;

  /** Requests one more terminal picker rewrite after the current filesystem write completes. */
  private terminalNetworkSelectionWriteQueued = false;

  /** Next timestamp at which a stale daemon restart may be retried after failure. */
  private daemonRestartBackoffUntilMs = 0;

  /** Guards terminal refreshes so watcher bursts cannot overlap process-table scans. */
  private terminalRefreshInFlight: Promise<readonly TerminalWindow[]> | undefined;

  /** Requests one more terminal refresh after the current process-table scan completes. */
  private terminalRefreshQueued = false;

  /** Carries an explicit title-query gesture across a coalesced terminal refresh. */
  private terminalPlatformAutomationQueued = false;

  /** Background poller that keeps terminals, containers, and compose routes current. */
  private routingSignalRefreshTimer: ReturnType<typeof setTimeout> | undefined;

  /** Current adaptive delay of the routing signal loop. */
  private routingSignalRefreshDelayMs = ROUTING_SIGNAL_REFRESH_INTERVAL_MS;

  /** Set by activity signals so the next reschedule returns to the fast interval. */
  private routingSignalActivityObserved = false;

  /** Cheap state fingerprint used to detect quiet ticks for idle backoff. */
  private routingSignalActivitySignature = "";

  /** Touches live compose routing TSVs so shim-side mtime TTLs survive idle backoff. */
  private composeRoutingFreshnessTimer: ReturnType<typeof setInterval> | undefined;

  /** Compose routing files written by the last publish; the freshness heartbeat touches exactly these. */
  private composeRoutingFreshnessPaths: readonly string[] = [];

  /** Container lifecycle event stream that replaces fast Docker polling while it is healthy. */
  private containerEventsWatcher: ContainerEventsWatcher | undefined;

  /** True while the sidebar tree view is visible in this window. */
  private sidebarVisible = false;

  /** Lightweight marker poller used when VS Code file events miss global storage writes. */
  private terminalAttachmentMarkerPollTimer: ReturnType<typeof setTimeout> | undefined;

  /** Debounces marker file events before scanning terminals. */
  private terminalAttachmentRefreshTimer: ReturnType<typeof setTimeout> | undefined;

  /** Keeps a short refresh burst alive while a newly hooked terminal appears in the process table. */
  private terminalAttachmentRefreshBurstUntilMs = 0;

  /** Networks that need compose route refresh because their terminal marker changed. */
  private readonly terminalAttachmentComposeRefreshNetworkIds = new Set<string>();

  /** Last stat-level signature of terminal hook marker files. */
  private terminalAttachmentMarkerSignature = "";

  /** Last per-file marker state used to scope lifecycle refreshes to affected networks. */
  private terminalAttachmentMarkerRows: readonly TerminalAttachmentMarkerStateRow[] = [];

  /** Last shared-state revision applied in this extension host. */
  private sharedNetworkStateRevision: string | undefined;

  /** Signature of the last durable registry state written or loaded. */
  private persistedNetworkStateSignature = "";

  /** True while applying file changes from another VS Code window. */
  private applyingSharedNetworkState = false;

  /** Shared documents apply immediately; their slower routing work drains one latest-state queue. */
  private sharedNetworkRoutingRefreshInFlight: Promise<void> | undefined;

  /** Revisions received during I/O request one trailing pass over the newest registry. */
  private sharedNetworkRoutingRefreshQueued = false;

  /** Terminal-only revisions never invalidate Compose; changed and removed owners retain their scope until drained. */
  private readonly sharedNetworkComposeRefreshNetworkIds = new Set<string>();

  /** Extension-local state changes that are not owned by the pure registry. */
  private readonly localChangeEvents = new SimpleEventEmitter<void>();

  /** VS Code event subscriptions owned by this service. */
  private readonly disposables: DisposableLike[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly processService?: PortManagerProcessService,
  ) {
    if (this.processService !== undefined) {
      this.browserDnsSyncCoordinator = new BrowserDnsSyncCoordinator({
        prepare: (batch) => ({ ...batch, daemonIncarnation: this.getBrowserDnsDaemonIncarnation() }),
        send: (batch) => this.processService!.syncBrowserDns(batch.records, batch.revision, batch.sharedStatePath),
        resolveRejected: (batch) => this.resolveRejectedBrowserDnsSync(batch),
        onResult: (batch, result) => this.recordBrowserDnsSyncResult(batch, result),
        onError: (batch) => {
          if (batch.daemonIncarnation === this.getBrowserDnsDaemonIncarnation()) {
            this.lastBrowserDnsPushSignature = undefined;
          }
        },
        schedule: (delay, callback) => setTimeout(callback, delay),
        cancel: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      });
    }
    this.sharedNetworkStateStore = new SharedLogicalNetworkStateStore({
      storageDirectory: this.context.globalStorageUri.fsPath,
    });
    this.terminalCandidateProvider = new NodeTerminalCandidateProvider();
    this.containerRuntime = new ContainerNetworkRuntimeAdapter();
    this.containerServiceDiscovery = new ContainerServiceDiscoveryAdapter();
    this.composePublishMutator = new ComposePublishMutator({
      storageDirectory: path.join(this.context.globalStorageUri.fsPath, "compose-overrides"),
      runCommand: runContainerCommand,
    });
    // All proxy owners and their native children consume the same host budget.
    const proxyResources = defaultProxyNetworkResources;
    this.proxyManager = new HostPortProxyManager(
      {
        resolve: (exposure) => this.resolveHostExposureTarget(exposure),
      },
      {
        nativeProxyPath: this.context.asAbsolutePath(getHostExposureProxyHelperRelativePath()),
        resources: proxyResources,
      },
    );
    this.hostGatewayProxy = new HostPortProxyManager(
      {
        resolve: (exposure) => this.resolveHostGatewayTarget(exposure),
      },
      {
        nativeProxyPath: this.context.asAbsolutePath(getHostExposureProxyHelperRelativePath()),
        resources: proxyResources,
      },
    );
    this.logicalPortRouter = new LogicalPortRouterManager(
      {
        resolve: (connection) => this.resolveLogicalPortRouterTarget(connection),
      },
      {
        nativeRouterPath: this.context.asAbsolutePath(getTcpRouterHelperRelativePath()),
        resources: proxyResources,
      },
    );
    this.processTracker = new ProcessTrackerManager({
      trackerPath: this.context.asAbsolutePath(getProcessTrackerHelperRelativePath()),
    });
    this.browserNetworkProxy = new BrowserNetworkProxyManager({
      resolve: (endpoint) => this.resolveBrowserNetworkProxyTarget(endpoint),
    }, {
      resources: proxyResources,
      tlsCredentials: {
        getCredentials: () => readBrowserTlsCredentials(),
      },
      onRetryDue: async () => {
        if (this.retainsBrowserNetworkProxyOwnership(this.browserNetworkProxyOwnershipGeneration)) {
          await this.syncBrowserNetworkProxies();
        } else {
          await this.demoteBrowserNetworkProxyOwner();
        }
      },
    });
    this.browserProxyRouteTableWatcher = new GeneratedRouteTableWatcher({
      expirationGraceMs: routeTableRefreshMarginMs(ROUTE_TABLE_TTL_MS),
      onChanged: () => {
        if (this.ownsBrowserNetworkProxyLease && !this.suppressRoutingRepairSideEffects) {
          void this.syncBrowserNetworkProxies().catch(() => undefined);
        }
      },
    });
    const nativeProcessLookupPath = this.context.asAbsolutePath(getProcessLookupHelperRelativePath());
    this.nativeProcessLookup = new NativeProcessLookupProvider({ helperPath: nativeProcessLookupPath });
    this.tcpConnectionProcessResolver = new NodeTcpConnectionProcessResolver({
      nativeLookupPath: nativeProcessLookupPath,
    });
    this.processTableProvider = new NodeProcessTableProvider({
      nativeLookupPath: nativeProcessLookupPath,
    });
    this.processEnvironmentProvider = new NodeProcessEnvironmentProvider({
      nativeLookupPath: nativeProcessLookupPath,
    });
    const loadedState = this.loadState();
    this.registry = new LogicalNetworkRegistry(BASE_RUNTIMES, loadedState);
    this.persistedNetworkStateSignature = stringifyPersistedNetworkState(
      loadedState ?? this.registry.getPersistedState(),
    );
    this.saveNormalizedPersistedStateIfChanged();
    this.vscodeWindowTerminalBinding = this.loadVscodeWindowTerminalBinding();
    this.disposables.push(
      this.registry.onDidChange(() => {
        this.refreshGuardedRuntimeRoutes();
        this.saveState();
        this.notifyRoutingActivity();
        this.invalidateRouterVerdictsOnAttachmentChange();
        this.syncProcessTrackerRoots();
        /*
         * Every window pushes DNS records, not just the control-plane owner.
         * Records derive from shared state, the daemon applies a full replace,
         * and the push is signature-deduped, so replays from many windows
         * converge; gating this on the owner lease is what used to freeze the
         * resolver when ownership moved between windows.
         */
        this.syncBrowserDnsRecords();
        if (this.ownsControlPlaneLease) {
          this.syncComposeRoutingFreshnessHeartbeat();
          this.syncContainerEventsWatcher();
        }
        if (!this.suppressRoutingRepairSideEffects) {
          if (this.ownsControlPlaneLease) {
            void this.runControlPlaneRegistrySideEffects();
          } else {
            // Data-plane leases intentionally survive a control-plane handoff.
            // Their owner must therefore consume shared registry changes even
            // when another VS Code window runs Docker/terminal discovery.
            if (this.ownsLogicalRouterLease) {
              void this.syncLogicalPortRouters();
            }
            if (this.ownsBrowserNetworkProxyLease) {
              void this.syncBrowserNetworkProxies();
            }
          }
        }
        this.reconcileVscodeWindowTerminalBinding();
      }),
    );
    if (this.processService !== undefined) {
      this.disposables.push(
        this.processService.onDidChange(() => {
          // DNS health and incarnation events matter in worker windows too;
          // proxy ownership must not gate full-table responder recovery.
          this.syncBrowserDnsRecords();
          this.refreshGuardedRuntimeRoutes();
          this.notifyRoutingActivity();
          if (!this.suppressRoutingRepairSideEffects) {
            if (this.ownsControlPlaneLease || this.ownsLogicalRouterLease) {
              void this.syncLogicalPortRouters();
            }
            if (this.ownsControlPlaneLease || this.ownsBrowserNetworkProxyLease) {
              void this.syncBrowserNetworkProxies();
            }
            if (this.ownsControlPlaneLease) {
              void this.writeTerminalNetworkSelectionFile();
              void this.detectAndRespawnEscapedServers();
            }
          }
          this.localChangeEvents.emit();
        }),
      );
    }
  }

  /** Loads terminal candidates and reopens persisted host exposures. */
  async start(): Promise<void> {
    this.disposables.push(
      this.sharedNetworkStateStore.watch(() => {
        void this.reloadSharedNetworkState().catch((error) => {
          devLog("ts-container-refresh", `shared-state refresh deferred: ${formatError(error)}`);
        });
      }),
      this.watchOwnerLeaseFiles(),
      vscode.window.onDidOpenTerminal((terminal) => {
        void this.adoptGuardedTerminal(terminal).catch(error => devLog("network-runtime", `terminal startup failed: ${formatError(error)}`));
        this.scheduleVscodeTerminalTitleRefresh(terminal);
        this.notifyRoutingActivity();
        if (this.ownsControlPlaneLease) {
          void this.refreshTerminals();
        }
      }),
      vscode.window.onDidCloseTerminal((terminal) => {
        const owner = this.guardedTerminals.get(terminal);
        if (owner !== undefined) {
          this.guardedTerminals.delete(terminal);
          void this.guardedRuntime?.closeShell(owner.launch.id).catch(error => devLog("network-runtime", `terminal exit cleanup failed: ${formatError(error)}`));
        }
        this.notifyRoutingActivity();
        if (this.ownsControlPlaneLease) {
          void this.refreshTerminals();
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration("portManager.containerRuntime") ||
          event.affectsConfiguration("portManager.containerEventsWatch") ||
          event.affectsConfiguration("portManager.enabled")
        ) {
          if (this.ownsControlPlaneLease) {
            this.stopContainerEventsWatcher();
            this.syncContainerEventsWatcher();
            this.lastBackgroundContainerRefreshAtMs = 0;
            void this.refreshRuntimeDescriptors();
            void this.refreshContainerServices({ background: true });
          }
        }
        if (event.affectsConfiguration("portManager.hostDefaultNetwork")) {
          // Settings changes raise no registry event, so repaint every window's
          // sidebar here; the router reads the setting on each connection.
          this.hostDefaultNetworkNoticeShown = false;
          this.localChangeEvents.emit();
        }
        if (event.affectsConfiguration("portManager")) {
          void this.refreshVscodeWindowTerminalEnvironment({ interactive: false });
          if (this.ownsControlPlaneLease || this.ownsLogicalRouterLease) {
            void this.syncLogicalPortRouters();
          }
          if (this.ownsControlPlaneLease || this.ownsBrowserNetworkProxyLease) {
            void this.syncBrowserNetworkProxies();
          }
          if (this.ownsControlPlaneLease) {
            void this.writeTerminalNetworkSelectionFile();
          }
        }
      }),
    );

    this.startOwnerLeaseHeartbeat();
    await this.reloadSharedNetworkState();
    // Constructor-loaded attachments do not emit a registry change. Seed the
    // new tracker process explicitly so terminals that survived an extension
    // host restart retain network attribution immediately.
    this.syncProcessTrackerRoots();
    // Same reason for browser DNS: an unchanged shared state emits no registry
    // change, but a freshly replaced daemon may still need the current records.
    this.syncBrowserDnsRecords();
    await this.refreshRuntimeDescriptors({ includeContainerRuntime: false });
    this.reconcileVscodeWindowTerminalBinding();
    await this.refreshVscodeWindowTerminalEnvironment({ interactive: false });
    await this.startControlPlaneOwnerIfAvailable();
  }

  /**
   * Keeps each lease this window actually owns fresh while heavier async work
   * is still in flight. Non-owner windows wake on the same timer but do no I/O.
   */
  private startOwnerLeaseHeartbeat(): void {
    if (this.ownerLeaseHeartbeatTimer !== undefined) {
      return;
    }

    this.ownerLeaseHeartbeatTimer = setInterval(() => {
      this.refreshOwnedLeaseHeartbeats();
    }, OWNER_LEASE_HEARTBEAT_INTERVAL_MS);
    this.ownerLeaseHeartbeatTimer.unref?.();
  }

  /** Renews owned leases and immediately relinquishes any lease another window replaced. */
  private refreshOwnedLeaseHeartbeats(): void {
    if (this.ownsControlPlaneLease && !tryAcquireControlPlaneOwnerLease()) {
      this.demoteControlPlaneOwner();
    }

    if (this.ownsLogicalRouterLease) {
      if (!this.retainsLogicalRouterOwnership(this.logicalRouterOwnershipGeneration)) {
        void this.demoteLogicalRouterOwner();
      } else if (this.gatewayClaimPorts.size > 0) {
        /*
         * Claims expire after the route-table TTL (15 seconds), while the heavy
         * idle reconcile can back off to 60 seconds. Renew only the already-owned
         * set here; discovering which ports are desired stays in reconciliation.
         */
        void this.syncGatewayClaimFiles([...this.gatewayClaimPorts]).catch(() => undefined);
      }
    }

    if (
      this.ownsBrowserNetworkProxyLease &&
      !this.retainsBrowserNetworkProxyOwnership(this.browserNetworkProxyOwnershipGeneration)
    ) {
      void this.demoteBrowserNetworkProxyOwner();
    }
  }

  /** Attempts to become the single automatic control-plane owner for this OS user. */
  private async startControlPlaneOwnerIfAvailable(): Promise<boolean> {
    // The lease already authorizes this window. Commands must not join a
    // pending Docker/Compose startup pass before running their own operation.
    if (this.ownsControlPlaneLease && readControlPlaneOwner()?.pid === process.pid) {
      return true;
    }
    if (this.controlPlaneOwnerStartupInFlight !== undefined) {
      return this.controlPlaneOwnerStartupInFlight;
    }

    this.controlPlaneOwnerStartupInFlight = this.startControlPlaneOwnerIfAvailableExclusive().finally(() => {
      this.controlPlaneOwnerStartupInFlight = undefined;
    });

    return this.controlPlaneOwnerStartupInFlight;
  }

  private async startControlPlaneOwnerIfAvailableExclusive(): Promise<boolean> {
    if (!tryAcquireControlPlaneOwnerLease()) {
      this.demoteControlPlaneOwner();
      this.localChangeEvents.emit();
      return false;
    }

    const becameOwner = !this.ownsControlPlaneLease;
    this.ownsControlPlaneLease = true;
    this.localChangeEvents.emit();

    if (becameOwner) {
      await this.startControlPlaneOwnerWatchers();
      await this.startControlPlaneOwnerServices();
    }

    return true;
  }

  /** Creates file watchers that would otherwise duplicate terminal refresh work in every window. */
  private async startControlPlaneOwnerWatchers(): Promise<void> {
    if (this.controlPlaneOwnerDisposables.length > 0) {
      return;
    }

    const terminalAttachmentMarkerDirectory = this.getTerminalAttachmentMarkerDirectoryPath();
    await fs.mkdir(terminalAttachmentMarkerDirectory, { recursive: true }).catch(() => undefined);
    const terminalAttachmentMarkerWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(terminalAttachmentMarkerDirectory, "*.tsv"),
    );
    const nativeTerminalAttachmentMarkerWatcher =
      this.watchTerminalAttachmentMarkers(terminalAttachmentMarkerDirectory);

    this.controlPlaneOwnerDisposables.push(
      terminalAttachmentMarkerWatcher,
      nativeTerminalAttachmentMarkerWatcher,
      terminalAttachmentMarkerWatcher.onDidCreate(() => {
        this.scheduleTerminalAttachmentRefreshBurst();
      }),
      terminalAttachmentMarkerWatcher.onDidChange(() => {
        this.scheduleTerminalAttachmentRefreshBurst();
      }),
      terminalAttachmentMarkerWatcher.onDidDelete(() => {
        this.scheduleTerminalAttachmentRefreshBurst();
      }),
    );
  }

  /** Runs startup convergence only in the elected owner window. */
  private async startControlPlaneOwnerServices(): Promise<void> {
    /*
     * Terminal hook agent calls have a short startup budget. Bring up the daemon,
     * generated route files, and localhost routers before Docker runtime probing
     * and Compose repair work so a cold VS Code launch can route immediately
     * instead of waiting for the slower control-plane reconciliation path.
     */
    this.syncBrowserDnsRecords();
    try {
      await this.convergeDaemonAndRoutingState();
      await this.syncLogicalPortRouters();
    } finally {
      /*
       * Restores Local DNS state macOS dropped at restart once the DNS
       * responder can answer the repair's final lookup check. Not awaited:
       * owner startup, and every command waiting on it, must not stall on an
       * administrator prompt. Runs even after a failed convergence so the
       * install offer gate always settles.
       */
      void this.repairBrowserDnsDriftAtStartup();
    }
    this.startRoutingSignalRefreshLoop();
    this.startTerminalAttachmentMarkerPolling();

    /*
     * Persisted terminal rows are durable but the discovered terminal-window
     * view is not. Recover surviving shells before slower Compose work so a
     * dead generation lock or unavailable container runtime cannot prevent
     * terminal routing from being restored after a VS Code restart.
     */
    await this.refreshTerminals({ background: true }).catch(() => []);

    await this.refreshVscodeWindowTerminalEnvironment({ interactive: false });
    await this.reopenPersistedExposures();
    await this.writeHostAccessBindingsFile();
    await this.repairPersistedPortManagerCloneComposeAttachments();
    await this.reconcileComposeOverrideFiles(undefined, { force: true });
    await this.reconcileComposeAttachmentPublishedPorts({ force: true });
    await this.writeComposeProjectRoutingFile({ forceComposeOverrideRefresh: true });
    await this.writeTerminalNetworkSelectionFile();
    /*
     * Container discovery only feeds the sidebar and live attachments, so the
     * runtime probe waits out the activation burst. Terminal discovery already
     * ran through its consumer gate above to recover persisted live shells.
     */
    await this.syncLogicalPortRouters();
    await this.syncBrowserNetworkProxies();
    this.syncComposeRoutingFreshnessHeartbeat();
    this.syncContainerEventsWatcher();
    this.scheduleDeferredOwnerStartupProbes();
  }

  /** Runs container-runtime probing after the cold-start burst has settled. */
  private scheduleDeferredOwnerStartupProbes(): void {
    const timer = setTimeout(() => {
      if (!this.ownsControlPlaneLease) {
        return;
      }

      void this.refreshRuntimeDescriptors({ includeContainerRuntime: true })
        .catch(() => undefined)
        .then(() => {
          if (this.ownsControlPlaneLease) {
            void this.refreshContainerServices({ background: true }).catch(() => []);
          }
        });
    }, OWNER_STARTUP_CONTAINER_PROBE_DELAY_MS);
    timer.unref?.();
  }

  /**
   * Detects the container runtime on demand for flows that need an up-to-date
   * runtime list before the deferred startup probe has run.
   */
  async ensureContainerRuntimeDetected(): Promise<void> {
    if (this.containerRuntime.getDescriptor() !== undefined) {
      return;
    }

    await this.refreshRuntimeDescriptors({ includeContainerRuntime: true }).catch(() => undefined);
  }

  /** Runs registry side effects only in the control-plane owner window. */
  private async runControlPlaneRegistrySideEffects(): Promise<void> {
    if (!this.ownsControlPlaneLease || !tryAcquireControlPlaneOwnerLease()) {
      this.demoteControlPlaneOwner();
      return;
    }

    void this.writeHostAccessBindingsFile();
    void this.writeComposeProjectRoutingFile();
    void this.writeTerminalNetworkSelectionFile();
    this.syncBrowserDnsRecords();
    void this.maybeOfferBrowserDnsResolverInstall();
    void this.syncLogicalPortRouters();
    void this.syncBrowserNetworkProxies();
  }

  /** Stops owner-only automatic work when another extension host owns the control plane. */
  private demoteControlPlaneOwner(): void {
    const wasControlPlaneOwner = this.ownsControlPlaneLease;
    this.sharedNetworkRoutingRefreshQueued = false;
    this.sharedNetworkComposeRefreshNetworkIds.clear();

    if (
      !this.ownsControlPlaneLease &&
      this.controlPlaneOwnerDisposables.length === 0 &&
      this.routingSignalRefreshTimer === undefined &&
      this.terminalAttachmentMarkerPollTimer === undefined
    ) {
      return;
    }

    this.ownsControlPlaneLease = false;
    if (this.routingSignalRefreshTimer !== undefined) {
      clearTimeout(this.routingSignalRefreshTimer);
      this.routingSignalRefreshTimer = undefined;
    }
    this.routingSignalRefreshDelayMs = ROUTING_SIGNAL_REFRESH_INTERVAL_MS;
    if (this.terminalAttachmentMarkerPollTimer !== undefined) {
      clearTimeout(this.terminalAttachmentMarkerPollTimer);
      this.terminalAttachmentMarkerPollTimer = undefined;
    }
    if (this.terminalAttachmentRefreshTimer !== undefined) {
      clearTimeout(this.terminalAttachmentRefreshTimer);
      this.terminalAttachmentRefreshTimer = undefined;
    }
    this.stopComposeRoutingFreshnessHeartbeat();
    this.stopContainerEventsWatcher();

    for (const disposable of this.controlPlaneOwnerDisposables.splice(0)) {
      disposable.dispose();
    }

    /*
     * Demotion can happen during a normal cross-window owner handoff or a
     * transient lease-write failure. Keep already-bound data-plane brokers alive
     * under their own leases so browser aliases, host exposures, and logical
     * routers do not drop every connection while another window takes over.
     */
    this.applyVscodeWindowTerminalEnvironment();
    releaseControlPlaneOwnerLease();
    if (wasControlPlaneOwner) {
      this.localChangeEvents.emit();
    }
  }

  /** Releases fixed localhost ports as soon as this window loses router ownership. */
  private async demoteLogicalRouterOwner(): Promise<void> {
    this.ownsLogicalRouterLease = false;
    this.logicalRouterOwnershipGeneration += 1;
    /*
     * Cleanup is deliberately idempotent. A stale sync can finish after the
     * heartbeat's first demotion pass, so a second pass must close anything it
     * managed to publish late instead of returning just because the flag is false.
     */
    await Promise.all([
      this.logicalPortRouter.releaseAll().catch(() => undefined),
      this.syncGatewayClaimFiles([]).catch(() => undefined),
    ]);
    // Publish availability only after fixed ports and their claim files are gone.
    releaseLogicalRouterOwnerLease();
  }

  /** Releases browser alias listeners immediately instead of waiting through route-retire grace. */
  private async demoteBrowserNetworkProxyOwner(): Promise<void> {
    this.ownsBrowserNetworkProxyLease = false;
    this.browserNetworkProxyOwnershipGeneration += 1;
    this.browserProxyRouteTableWatcher.clear();
    // As with logical routers, repeat cleanup catches host gateways opened by an
    // old reconciliation after its first asynchronous demotion pass began.
    await Promise.all([
      this.syncHostGatewayProxies([]).catch(() => undefined),
      this.browserNetworkProxy.releaseAll().catch(() => undefined),
    ]);
    releaseBrowserNetworkProxyOwnerLease();
  }

  /** Fences logical-router writes against a lease document replaced by another window. */
  private retainsLogicalRouterOwnership(generation: number): boolean {
    const owner = readLogicalRouterOwner();
    return (
      this.ownsLogicalRouterLease &&
      generation === this.logicalRouterOwnershipGeneration &&
      owner?.pid === process.pid &&
      tryAcquireLogicalRouterOwnerLease()
    );
  }

  /** Fences browser-proxy writes against a lease document replaced by another window. */
  private retainsBrowserNetworkProxyOwnership(generation: number): boolean {
    const owner = readBrowserNetworkProxyOwner();
    return (
      this.ownsBrowserNetworkProxyLease &&
      generation === this.browserNetworkProxyOwnershipGeneration &&
      owner?.pid === process.pid &&
      tryAcquireBrowserNetworkProxyOwnerLease()
    );
  }

  /** Returns the latest logical network snapshot for the sidebar. */
  getSnapshot(): NetworkSnapshot {
    const hostDefaultNetwork = this.getHostDefaultNetwork();

    return {
      ...this.registry.getSnapshot(),
      ...(this.vscodeWindowTerminalBinding !== undefined
        ? { vscodeWindowTerminalBinding: this.vscodeWindowTerminalBinding }
        : {}),
      ...(hostDefaultNetwork !== undefined ? { hostDefaultNetwork } : {}),
      controlPlane: this.getControlPlaneStatus(),
    };
  }

  /**
   * Returns the one network that answers host localhost clients carrying no
   * network identity, or undefined when such connections are refused.
   *
   * Read from the machine-scoped setting on every call so all windows agree,
   * whichever of them currently owns the router.
   */
  getHostDefaultNetwork(): HostDefaultNetworkSelection | undefined {
    return resolveHostDefaultNetwork(this.registry.getSnapshot().networks, readHostDefaultNetworkSetting());
  }

  /** Returns this extension host's current role in the cross-window control plane. */
  getControlPlaneStatus(): ControlPlaneStatus {
    const nowMs = Date.now();
    const owner = readControlPlaneOwnerForDisplay(nowMs);
    const ownerActive = isActiveControlPlaneOwner(owner, nowMs);
    const ownerUpdatedAtMs = owner === undefined ? undefined : Date.parse(owner.updatedAt);
    const leaseExpiresAt =
      ownerUpdatedAtMs === undefined || Number.isNaN(ownerUpdatedAtMs)
        ? undefined
        : new Date(ownerUpdatedAtMs + CONTROL_PLANE_OWNER_LEASE_MS).toISOString();
    const role =
      this.ownsControlPlaneLease && owner?.pid === process.pid && ownerActive
        ? "owner"
        : ownerActive
          ? "worker"
          : "unowned";

    return {
      role,
      currentPid: process.pid,
      ownerPid: owner?.pid,
      ownerFocusPid: owner?.focusPid,
      ownerTitle: owner?.title,
      ownerWorkspaceUri: owner?.workspaceUri,
      ownerActive,
      ownerUpdatedAt: owner?.updatedAt,
      leaseExpiresAt,
    };
  }

  /**
   * Brings the elected owner VS Code process to the foreground without sending
   * a file request back to the owner extension host.
   */
  async focusControlPlaneOwnerWindow(): Promise<boolean> {
    const controlPlane = this.getControlPlaneStatus();
    if (!controlPlane.ownerActive || controlPlane.ownerPid === undefined) {
      return false;
    }

    if (controlPlane.role === "owner") {
      await vscode.commands.executeCommand("workbench.view.extension.portManager");
      await vscode.commands.executeCommand("portManager.processes.focus");
      return true;
    }

    const processRows = await this.processTableProvider.list().catch(() => []);
    if (await focusOwnerWindowByPid(controlPlane.ownerPid, controlPlane.ownerFocusPid, processRows)) {
      return true;
    }

    return openControlPlaneOwnerWorkspace(controlPlane.ownerWorkspaceUri);
  }

  /**
   * Transfers control-plane ownership to THIS window instead of navigating to
   * the current owner. Steals the owner lease for this process and boots the
   * owner watchers/services here; the previous owner observes the lease-file
   * change through watchOwnerLeaseFiles and demotes itself in
   * refreshOwnerLeaseFromFileSignal, so exactly one window keeps running the
   * automatic control-plane side effects. Returns true when this window holds
   * the owner lease afterwards.
   */
  async takeControlPlaneOwnership(): Promise<boolean> {
    if (this.ownsControlPlaneLease && readControlPlaneOwner()?.pid === process.pid) {
      return true;
    }

    if (!writeControlPlaneOwnerLease(Date.now())) {
      return false;
    }

    // Acquiring the lease is synchronous; startup continues independently.
    // DNS repair and terminal commands perform their own necessary readiness
    // checks and must not wait for unrelated Compose convergence.
    void this.startControlPlaneOwnerIfAvailable().catch(error => {
      devLog("ts-control-plane", `owner startup failed: ${formatError(error)}`);
    });
    this.localChangeEvents.emit();
    return readControlPlaneOwner()?.pid === process.pid;
  }

  /** Returns daemon status when process service is available for the sidebar. */
  getDaemonStatus(): AgentDaemonStatus {
    return this.processService?.getSnapshot().daemon ?? createDisconnectedDaemonStatus();
  }

  /** Returns the latest daemon route/process snapshot for routing status UI. */
  getAgentSnapshot(): AgentSnapshot {
    return this.processService?.getSnapshot() ?? createDisconnectedAgentSnapshot();
  }

  /**
   * Returns a browser-facing URL whose host is unique per logical network.
   * Browser aliases always enter through the browser proxy loopback band so the
   * proxy can normalize Host/Origin headers before Vite or similar dev servers
   * see the request.
   */
  async getBrowserIsolatedUrl(managedProcess: ManagedProcess): Promise<string | undefined> {
    const networks = this.registry.getSnapshot().networks;
    this.syncBrowserDnsRecords();

    if (!isBrowserProxyProcess(managedProcess, networks)) {
      return undefined;
    }

    const desiredEndpoint = buildBrowserProxyEndpoint(managedProcess, networks, true);
    const owner = readBrowserNetworkProxyOwner();
    const published = findPublishedBrowserProxyEndpoint(owner, desiredEndpoint);
    if (isActiveBrowserNetworkProxyOwner(owner, Date.now()) && owner?.pid !== globalThis.process.pid) {
      if (published === undefined) {
        return undefined;
      }
      return formatBrowserNetworkProxyUrl({ ...desiredEndpoint, ...published, listenPort: published.listenPort });
    }
    const endpoint = await this.ensureBrowserNetworkProxyEndpointAsOwner(desiredEndpoint);
    if (endpoint !== undefined) {
      return formatBrowserNetworkProxyUrl(endpoint);
    }

    // Another window can win election between the first owner read and our
    // acquire. Use its publication instead of opening a second alias listener.
    const currentOwner = readBrowserNetworkProxyOwner();
    const currentPublished = findPublishedBrowserProxyEndpoint(currentOwner, desiredEndpoint);
    return currentPublished === undefined
      ? undefined
      : formatBrowserNetworkProxyUrl({
          ...desiredEndpoint,
          ...currentPublished,
          listenPort: currentPublished.listenPort,
        });
  }

  /** Opens an on-demand browser endpoint only after winning the shared data-plane lease. */
  private async ensureBrowserNetworkProxyEndpointAsOwner(
    endpoint: BrowserNetworkProxyEndpoint,
  ): Promise<ActiveBrowserNetworkProxyEndpoint | undefined> {
    if (!tryAcquireBrowserNetworkProxyOwnerLease()) {
      if (this.ownsBrowserNetworkProxyLease) {
        await this.demoteBrowserNetworkProxyOwner();
      }
      return undefined;
    }

    this.ownsBrowserNetworkProxyLease = true;
    const ownershipGeneration = this.browserNetworkProxyOwnershipGeneration;
    const activeEndpoint = await this.browserNetworkProxy.ensure(endpoint);
    if (!this.retainsBrowserNetworkProxyOwnership(ownershipGeneration)) {
      await this.demoteBrowserNetworkProxyOwner();
      return undefined;
    }

    return activeEndpoint;
  }

  /** Opens Port Manager browser URLs through the platform default browser. */
  async openBrowserUrl(url: string, fallbackNetworkId?: string): Promise<void> {
    await vscode.env.openExternal(vscode.Uri.parse(this.resolveBrowserTargetUrl(url, fallbackNetworkId)));
  }

  /** Resolves localhost only for the terminal that supplied an unambiguous attachment. */
  async getTerminalBrowserFallbackNetworkId(terminal: vscode.Terminal): Promise<string | undefined> {
    const windowNetworkId = this.vscodeWindowTerminalBinding?.status === "attached"
      ? this.vscodeWindowTerminalBinding.networkId
      : undefined;
    try {
      const terminalPid = await terminal.processId;
      const candidates = this.registry.getSnapshot().attachments.filter((candidate) => candidate.status === "attached");
      return selectTerminalNetworkFallback(terminalPid, candidates, windowNetworkId);
    } catch {
      return windowNetworkId;
    }
  }

  /** Canonicalizes a self-identifying routed browser URL without changing public links. */
  private resolveBrowserTargetUrl(url: string, fallbackNetworkId?: string): string {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return url;
    }
    const logicalPort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    if (!isTcpPort(logicalPort)) {
      return url;
    }
    const networks = this.registry.getSnapshot().networks;
    const protocol = browserProxyPublicProtocol(networks, true);
    const owner = readBrowserNetworkProxyOwner();
    const foreignOwner = isActiveBrowserNetworkProxyOwner(owner, Date.now()) && owner?.pid !== globalThis.process.pid;
    const targets: NetworkBrowserTarget[] = buildBrowserDnsRecords(networks).flatMap((record) => {
      const desiredEndpoint = buildBrowserProxyEndpointFor(record.networkId, logicalPort, networks, true);
      const published = findPublishedBrowserProxyEndpoint(owner, desiredEndpoint);
      if (foreignOwner && published === undefined) {
        return [];
      }
      const active = this.browserNetworkProxy.get(record.networkId, logicalPort);
      return [{
        networkId: record.networkId,
        routedLoopbackHost: loopbackAddressForNetwork(record.networkId),
        browserLoopbackHost: record.address,
        publicHost: published?.publicHost ?? record.secureHostname,
        publicProtocol: published?.publicProtocol ?? protocol ?? "http",
        logicalPort,
        sourceHosts: [record.hostname, record.secureHostname, ...(published?.publicHost === undefined ? [] : [published.publicHost])],
        ...(published === undefined && active === undefined
          ? {}
          : { publicPort: published?.listenPort ?? active?.listenPort }),
      }];
    });
    return resolveNetworkBrowserTargetUrl(url, targets, fallbackNetworkId);
  }

  /** Builds a sudo shell script that points macOS single-label resolvers at Port Manager DNS. */
  createBrowserDnsResolverSetupScript(): string {
    return buildBrowserDnsResolverSetupScript(
      this.buildBrowserDnsRecordsForCurrentSettings(this.registry.getSnapshot().networks),
      this.getBrowserDnsRuntimeState().port,
    );
  }

  /** Returns browser DNS resolver installation state for diagnostics UI. */
  getBrowserDnsResolverStatus(): BrowserDnsResolverStatus {
    const networkSnapshot = this.registry.getSnapshot();
    const agentSnapshot = this.getAgentSnapshot();
    const records = this.buildBrowserDnsRecordsForCurrentSettings(networkSnapshot.networks);

    if (records.length > 0) {
      this.warmBrowserDnsAliasStatus();
    }

    const browserDnsState = this.getBrowserDnsRuntimeState();
    return buildBrowserDnsResolverStatus(
      records,
      browserDnsState.port,
      browserDnsState.running,
      agentSnapshot.processes,
      agentSnapshot.routes,
      networkSnapshot.networks,
      this.browserNetworkProxy,
    );
  }

  /**
   * Starts one non-blocking lo0 probe when cached diagnostics are stale.
   *
   * The synchronous status getter deliberately returns the last cached aliases
   * immediately. Completion invalidates the tree through the service's local
   * event channel, so Diagnostics repaints with the fresh result without ever
   * spawning ifconfig on the extension-host render stack.
   */
  private warmBrowserDnsAliasStatus(): void {
    if (process.platform !== "darwin") {
      return;
    }
    const trustStatus = readCachedBrowserTlsTrustStatus(BROWSER_TLS_CA_CERT_PATH, BROWSER_TLS_SERVER_CERT_PATH);
    const aliasesFresh = loopbackAliasCacheIsFresh();
    if (aliasesFresh && trustStatus.state !== "checking") {
      return;
    }
    if (this.browserDnsAliasStatusRefreshInFlight !== undefined) {
      return;
    }

    const refresh = Promise.all([
      aliasesFresh ? Promise.resolve(readCachedLoopbackAliasAddresses()) : readLoopbackAliasAddresses(),
      trustStatus.state === "checking"
        ? refreshBrowserTlsTrustStatus(BROWSER_TLS_CA_CERT_PATH, BROWSER_TLS_SERVER_CERT_PATH)
        : Promise.resolve(trustStatus),
    ])
      .then(() => {
        this.localChangeEvents.emit();
        this.maybeOfferBrowserDnsResolverInstall();
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.browserDnsAliasStatusRefreshInFlight === refresh) {
          this.browserDnsAliasStatusRefreshInFlight = undefined;
        }
      });
    this.browserDnsAliasStatusRefreshInFlight = refresh;
  }

  /**
   * Installs macOS resolver rows so browser URLs can use network names as hosts.
   * The administrator prompt opens only when root-owned state drifted from the
   * alias → loopback mapping (see installBrowserDnsResolversExclusive) or the
   * caller passes an explicit force flag from a user's escalation choice.
   */
  async installBrowserDnsResolvers(
    options: {
      readonly forceTlsRenewal?: boolean;
      /**
       * Reapply resolver, hosts, and loopback setup even without drift. Only an
       * explicit "reapply with administrator privileges" choice may set this.
       */
      readonly forceResolverSetup?: boolean;
      readonly triggerDescription?: string;
    } = {},
  ): Promise<BrowserDnsResolverStatus> {
    if (this.browserDnsResolverInstallInFlight !== undefined) {
      return this.browserDnsResolverInstallInFlight;
    }

    this.browserDnsResolverInstallInFlight = this.installBrowserDnsResolversExclusive(options);
    try {
      return await this.browserDnsResolverInstallInFlight;
    } finally {
      this.browserDnsResolverInstallInFlight = undefined;
    }
  }

  /**
   * Rebuilds the host-side Local DNS path after reboot or resolver drift.
   *
   * Recovery re-probes lo0 and rereads `/etc/resolver` and `/etc/hosts` instead
   * of trusting cached diagnostics, so aliases macOS dropped at reboot are still
   * found. When that root-owned state already matches every alias → loopback
   * mapping, only the user-owned layers (daemon DNS table, Keychain trust, proxy
   * listeners) are repaired and no administrator prompt opens. The caller may
   * pass `forcePrivilegedSetup` only after the user explicitly asks to reapply
   * the privileged script (for example to restart a wedged mDNSResponder).
   */
  async repairLocalDns(options: { readonly forcePrivilegedSetup?: boolean } = {}): Promise<BrowserDnsResolverStatus> {
    await this.flushBrowserDnsDaemonSync();

    return this.installBrowserDnsResolvers({
      forceResolverSetup: options.forcePrivilegedSetup === true,
      triggerDescription: "Local DNS recovery was requested",
    });
  }

  /**
   * Reissues the dev TLS leaf certificate for the current alias set even when
   * it is not due yet. The root CA is preserved so existing keychain trust
   * keeps working; browser HTTPS listeners rotate on the next proxy sync.
   */
  async renewBrowserTlsCertificate(): Promise<BrowserDnsResolverStatus> {
    return this.installBrowserDnsResolvers({
      forceTlsRenewal: true,
      triggerDescription: "a browser TLS certificate renewal was requested",
    });
  }

  /**
   * Repairs the browser alias for one network. Stale certificate material
   * (expired, expiring, or missing this alias's hostname) forces a leaf
   * reissue. Keychain trust problems do not: trust lives in the user's login
   * keychain and is restored without root. Other gaps go through the drift-gated
   * install path, which stays promptless when root-owned state is current.
   */
  async repairBrowserDnsAlias(networkId: string): Promise<BrowserDnsResolverStatus> {
    const record = this.getBrowserDnsResolverStatus().records.find(
      (candidate) => candidate.networkId === networkId,
    );
    const tlsState = readBrowserTlsCertificateState();
    const certificateStale =
      record !== undefined &&
      tlsState.available &&
      (tlsState.expired || tlsState.expiresSoon || !browserTlsStateCoversRecord(tlsState, record));

    return this.installBrowserDnsResolvers({
      forceTlsRenewal: certificateStale,
      triggerDescription:
        record === undefined
          ? "a browser alias repair was requested"
          : `the browser alias for logical network "${record.networkName}" needs repair (${record.tlsStatusDetail ?? "alias setup missing"})`,
    });
  }

  /**
   * Refreshes every non-mutating browser-access signal used by clean-machine
   * initialization. This verifies Keychain trust and the daemon DNS heartbeat
   * instead of treating generated files as proof of a working setup.
   */
  async verifyBrowserAccessReadiness(): Promise<BrowserDnsResolverStatus> {
    if (process.platform !== "darwin") {
      return this.getBrowserDnsResolverStatus();
    }

    // A failed probe keeps the last good lo0 snapshot rather than an empty set.
    await probeLoopbackAliasAddresses();
    invalidateBrowserTlsTrustStatus();
    await refreshBrowserTlsTrustStatus(BROWSER_TLS_CA_CERT_PATH, BROWSER_TLS_SERVER_CERT_PATH);
    await this.flushBrowserDnsDaemonSync();
    const status = this.getBrowserDnsResolverStatus();
    if (status.records.length === 0) {
      return status;
    }
    if (!status.dnsRunning) {
      throw new Error("The Port Manager Local DNS responder did not report ready after synchronization.");
    }
    if (status.missingCount > 0) {
      const trustFailure = status.tlsTrustState === "untrusted" ? status.tlsTrustDetail : undefined;
      const incompleteAliases = status.records
        .filter((record) => !record.configured)
        .map((record) => record.hostname)
        .join(", ");
      throw new Error(
        trustFailure ?? `Browser DNS/TLS setup is incomplete for: ${incompleteAliases || "unknown alias"}.`,
      );
    }
    await verifyBrowserDnsAliasesResolve(status.records);
    return status;
  }

  /** Terminal-band loopback addresses for every network, for consolidated alias setup. */
  private collectTerminalLoopbackAddresses(): readonly string[] {
    // The global network's fixed aliases ride the same consolidated approval so
    // unattached terminals are ready the first time any network prompts.
    const globalAddresses = readPortManagerSettings().globalNetwork
      ? [
          loopbackAddressForNetwork(GLOBAL_LOGICAL_NETWORK_ID),
          browserLoopbackAddressForNetwork(GLOBAL_LOGICAL_NETWORK_ID),
          hostLocalGatewayLoopbackAddressForNetwork(GLOBAL_LOGICAL_NETWORK_ID),
        ]
      : [];

    return [
      ...new Set([
        ...globalAddresses,
        ...this.registry
          .getSnapshot()
          .networks.map((network) => loopbackAddressForNetwork(network.id))
          .filter((address) => address !== "127.0.0.1"),
      ]),
    ];
  }

  /**
   * Interactive alias preparation for attach flows. One osascript approval
   * configures every network's loopback aliases plus the full browser DNS
   * setup, so attaching another network later does not prompt again. The
   * prompt names the network that triggered the request.
   */
  async ensureTerminalRoutingHostReadyForNetwork(
    network: Pick<LogicalNetwork, "id" | "name">,
    mode: "auto" | "loopback" | "high-port",
  ): Promise<void> {
    const address = loopbackAddressForNetwork(network.id);
    // The network's address never moves, so only a confirmed-absent alias
    // (typically dropped by macOS at reboot) justifies the admin prompt. An
    // unknown probe result defers to the attach script's own alias check.
    const aliases = await probeLoopbackAliasAddresses();
    if (aliases === undefined || aliases.has(address)) {
      if (aliases === undefined && process.platform === "darwin") {
        devLog("ts-browser-dns", `terminal alias probe failed address=${address}; skipping admin prompt`);
      }
      return;
    }

    if (mode === "auto") {
      await ensureLoopbackAddressRoutingHostReady(address, mode);
      return;
    }

    try {
      const networks = this.registry.getSnapshot().networks;
      const records = this.buildBrowserDnsRecordsForCurrentSettings(networks);
      const terminalAddresses = this.collectTerminalLoopbackAddresses();
      const script =
        records.length > 0
          ? buildBrowserDnsResolverSetupScript(records, this.getBrowserDnsRuntimeState().port, {
              additionalLoopbackAddresses: terminalAddresses,
            })
          : buildLoopbackAliasSetupScript(terminalAddresses.length > 0 ? terminalAddresses : [address]);

      await runShellScriptWithAdministratorPrivileges(
        script,
        buildNetworkAdminSetupPromptMessage({
          triggerDescription: `terminal routing was attached to logical network "${network.name}"`,
          networkNames: networks.map((item) => item.name),
          includesBrowserDnsSetup: records.length > 0,
        }),
      );
      invalidateLoopbackAliasCache();
      if (records.length > 0) {
        await ensureBrowserTlsCertificateTrustedForCurrentUser().catch(() => undefined);
        // The approval already covered the full browser DNS setup, so the
        // background path must not offer the same setup again.
        this.clearBrowserDnsInstallOfferSignature();
        this.browserNetworkProxy.retryFailedEndpointsNow();
        void this.syncBrowserNetworkProxies().catch(() => undefined);
      }
      this.localChangeEvents.emit();
    } catch (error) {
      throw new Error(loopbackAddressRoutingFailureMessage(mode, "VS Code terminal default not applied."), {
        cause: error,
      });
    }

    if (!(await isLoopbackAddressAliasConfiguredAsync(address))) {
      throw new Error(loopbackAddressRoutingFailureMessage(mode, "VS Code terminal default not applied."));
    }
  }

  /** Removes only Port Manager-owned browser resolver files for current aliases. */
  async cleanupBrowserDnsResolvers(): Promise<BrowserDnsResolverStatus> {
    const status = this.getBrowserDnsResolverStatus();
    if (!status.supported || status.records.length === 0) {
      return status;
    }

    await runShellScriptWithAdministratorPrivileges(
      buildBrowserDnsResolverCleanupScript(status.records),
      `Port Manager needs administrator privileges to remove its macOS browser DNS aliases, loopback aliases, and local hosts entries for logical networks: ${formatNetworkNameList(
        status.records.map((record) => record.networkName),
      )}.`,
    );
    this.localChangeEvents.emit();
    return this.getBrowserDnsResolverStatus();
  }

  private async installBrowserDnsResolversExclusive(
    options: {
      readonly forceTlsRenewal?: boolean;
      readonly forceResolverSetup?: boolean;
      readonly triggerDescription?: string;
    },
  ): Promise<BrowserDnsResolverStatus> {
    const status = this.getBrowserDnsResolverStatus();
    if (!status.supported || status.records.length === 0) {
      return status;
    }

    /*
     * Escalate only on fresh evidence that root-owned state disagrees with the
     * alias → loopback mapping. The cached `configured` flags must not decide
     * this: they fold in the lo0 alias cache (empty right after invalidation)
     * and the 30-second Keychain trust cache (`checking` once it lapses), which
     * reported every alias missing and asked for the administrator password
     * while every address was unchanged. A failed verification is not drift
     * either; the root rewrite cannot fix a stale daemon table or resolver answer.
     */
    const forced = options.forceTlsRenewal === true || options.forceResolverSetup === true;
    const drift = await this.detectBrowserDnsPrivilegedDrift(status.records);
    const driftDescription = describeBrowserDnsDrift(drift);
    devLog(
      "ts-browser-dns",
      `install escalate=${forced || drift.length > 0} forced=${forced} drift=${drift.length}${driftDescription === undefined ? "" : ` (${driftDescription})`}`,
    );
    if (!forced && drift.length === 0) {
      return this.recoverBrowserDnsWithoutPrivileges();
    }

    const triggerDescription =
      options.triggerDescription === undefined
        ? driftDescription ?? "browser alias setup was requested"
        : driftDescription === undefined
          ? options.triggerDescription
          : `${options.triggerDescription} (${driftDescription})`;

    await runShellScriptWithAdministratorPrivileges(
      buildBrowserDnsResolverSetupScript(
        status.records,
        status.dnsPort,
        {
          forceTlsRenewal: options.forceTlsRenewal === true,
          additionalLoopbackAddresses: this.collectTerminalLoopbackAddresses(),
        },
      ),
      buildNetworkAdminSetupPromptMessage({
        triggerDescription,
        networkNames: status.records.map((record) => record.networkName),
        includesBrowserDnsSetup: true,
      }),
    );
    // The privileged script may have recreated aliases that disappeared at
    // reboot. Refresh before returning so the UI reports the repair result,
    // rather than the cache state that triggered it.
    invalidateLoopbackAliasCache();
    await readLoopbackAliasAddresses().catch(() => undefined);
    await ensureBrowserTlsCertificateTrustedForCurrentUser();
    this.localChangeEvents.emit();
    this.browserNetworkProxy.retryFailedEndpointsNow();
    await this.syncBrowserNetworkProxies().catch(() => undefined);

    this.clearBrowserDnsInstallOfferSignature();
    // Do not accept generated files as proof. The final gate refreshes the
    // daemon heartbeat, evaluates Keychain trust, and asks macOS getaddrinfo
    // to resolve every public alias to its exact per-network loopback address.
    const installedStatus = await this.verifyBrowserAccessReadiness();
    if (!installedStatus.dnsRunning) {
      throw new Error("Browser DNS files were installed, but the Port Manager DNS responder is not running.");
    }
    if (installedStatus.missingCount > 0) {
      const missingAliases = installedStatus.records
        .filter((record) => !record.configured)
        .map((record) => record.hostname)
        .join(", ");
      throw new Error(`Browser DNS/TLS verification failed for: ${missingAliases || "unknown alias"}.`);
    }
    return installedStatus;
  }

  /**
   * Compares root-owned DNS state with the expected alias → loopback mapping
   * using fresh reads only: a new `ifconfig lo0` probe (unknown on failure) and
   * stat-validated `/etc/resolver`, `/etc/hosts`, and TLS material. The pure
   * policy in core/networks/browser-dns-drift decides what counts as drift.
   */
  private async detectBrowserDnsPrivilegedDrift(
    records: readonly NetworkDnsRecord[],
  ): Promise<readonly BrowserDnsDriftReason[]> {
    const loopbackAliases = await probeLoopbackAliasAddresses();
    const tlsState = readBrowserTlsCertificateState();
    const secureResolverConfigured = isBrowserDnsResolverConfigured(BROWSER_SECURE_DNS_SUFFIX);
    const ownedHostsEntries = readBrowserDnsOwnedHostsEntries();

    return detectBrowserDnsDrift(
      records.map((record) => ({
        hostname: record.hostname,
        expectedAddress: record.address,
        loopbackAliases,
        resolverConfigured: secureResolverConfigured && isBrowserDnsResolverConfigured(record.hostname),
        hostsAddresses: readBrowserDnsHostsAddresses(record.hostname),
        ownedHostsAddresses: ownedHostsEntries
          .filter((entry) => entry.hostname === record.hostname)
          .map((entry) => entry.address),
        tls: {
          available: tlsState.available,
          coversHostname: browserTlsStateCoversRecord(tlsState, record),
          expired: tlsState.expired,
        },
      })),
    );
  }

  /**
   * Repairs every Local DNS layer the user owns, then proves the result.
   *
   * Runs when root-owned state already matches the alias mapping, which is the
   * usual case when an older alias stops routing: the daemon's DNS table or
   * responder lagged, Keychain trust lapsed, or a proxy listener dropped. The
   * daemon table is re-pushed, trust is restored in the login keychain only if
   * a fresh check returns an actual `untrusted` verdict (a timed-out check is
   * `checking` and never re-registers the CA, whose keychain dialog would ask
   * for the password again), failed proxy endpoints are retried, and
   * getaddrinfo must resolve every alias. Failure raises
   * LocalDnsRecoveryWithoutPrivilegesError instead of an administrator prompt.
   */
  private async recoverBrowserDnsWithoutPrivileges(): Promise<BrowserDnsResolverStatus> {
    try {
      await this.flushBrowserDnsDaemonSync();
      invalidateBrowserTlsTrustStatus();
      const trust = await refreshBrowserTlsTrustStatus(BROWSER_TLS_CA_CERT_PATH, BROWSER_TLS_SERVER_CERT_PATH);
      if (trust.state === "untrusted") {
        await ensureBrowserTlsCertificateTrustedForCurrentUser();
      }
      this.browserNetworkProxy.retryFailedEndpointsNow();
      await this.syncBrowserNetworkProxies().catch(() => undefined);

      const verifiedStatus = await this.verifyBrowserAccessReadiness();
      this.clearBrowserDnsInstallOfferSignature();
      this.localChangeEvents.emit();
      return verifiedStatus;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      devLog("ts-browser-dns", `promptless recovery failed: ${detail}`);
      this.localChangeEvents.emit();
      throw new LocalDnsRecoveryWithoutPrivilegesError(detail, { cause: error });
    }
  }

  /**
   * Offers one user-driven resolver repair for each distinct missing alias set.
   *
   * Only the owner window offers, and only after its startup repair settled,
   * so several windows or a startup administrator prompt never add duplicate
   * notifications. The decision also waits for fresh inputs: an empty lo0
   * cache or a pending Keychain check reads as "every alias missing", which
   * showed the setup notification on every launch of a healthy Mac.
   */
  private maybeOfferBrowserDnsResolverInstall(): void {
    if (
      !this.ownsControlPlaneLease ||
      this.browserDnsStartupRepairState === "pending" ||
      this.browserDnsStartupRepairState === "running"
    ) {
      return;
    }
    if (process.platform === "darwin" && !browserDnsOfferInputsFresh()) {
      // The refresh calls back here once lo0 and Keychain trust were reread.
      this.warmBrowserDnsAliasStatus();
      return;
    }

    const status = this.getBrowserDnsResolverStatus();
    if (!status.supported || status.missingCount === 0) {
      if (status.supported && status.missingCount === 0) {
        this.browserDnsStartupRepairState = "idle";
        this.clearBrowserDnsInstallOfferSignature();
      }
      return;
    }
    if (this.browserDnsStartupRepairState === "handled") {
      // The startup repair already warned about this drift with a repair action.
      return;
    }

    const signature = status.records
      .filter((record) => !record.configured)
      .map((record) =>
        [
          record.hostname,
          record.address,
          status.dnsPort,
          record.resolverConfigured ? "resolver-ok" : "resolver-missing",
          record.loopbackAliasConfigured ? "loopback-ok" : "loopback-missing",
          record.hostsConfigured ? "hosts-ok" : "hosts-missing",
          record.tlsConfigured ? "tls-ok" : "tls-missing",
        ].join(":"),
      )
      .sort()
      .join("|");
    if (
      signature.length === 0 ||
      this.browserDnsInstallOfferSignature === signature ||
      this.context.globalState.get<string>(BROWSER_DNS_INSTALL_OFFER_SIGNATURE_KEY) === signature
    ) {
      return;
    }

    // Session-local throttling prevents concurrent refreshes from stacking the
    // same notification. Durable suppression is written only when the user
    // explicitly dismisses it, never before an install that may fail.
    this.browserDnsInstallOfferSignature = signature;
    const previouslyConfigured = hasBrowserDnsSetupEvidence();
    const installAction = previouslyConfigured ? "Repair Local DNS" : "Install Browser DNS";
    void vscode.window
      .showInformationMessage(buildBrowserDnsInstallOfferMessage(status, previouslyConfigured), installAction)
      .then(async (selection) => {
        if (selection !== installAction) {
          this.rememberBrowserDnsInstallOfferSignature(signature);
          return;
        }

        // Only the notification action, sidebar command, or another explicit
        // user gesture may cross into the privileged installer.
        try {
          await this.installBrowserDnsResolvers({
            triggerDescription: "browser alias installation was requested from the Port Manager notification",
          });
        } catch (error) {
          this.clearBrowserDnsInstallOfferSignature();
          const retry = await vscode.window.showErrorMessage(
            `Port Manager browser DNS/TLS setup failed: ${error instanceof Error ? error.message : String(error)}`,
            "Retry Setup",
          );
          if (retry === "Retry Setup") {
            void vscode.commands.executeCommand("portManager.installBrowserDnsResolvers");
          }
        }
      });
  }

  /**
   * The background path may advertise missing DNS/TLS setup but must never run
   * it. Remembering the offered state prevents repeat notifications every launch;
   * a network rename or changed alias set produces a new one-time offer.
   */
  private rememberBrowserDnsInstallOfferSignature(signature: string): void {
    this.browserDnsInstallOfferSignature = signature;
    void this.context.globalState.update(BROWSER_DNS_INSTALL_OFFER_SIGNATURE_KEY, signature);
  }

  /** Clears the offer throttle after the current browser alias set is fully installed. */
  private clearBrowserDnsInstallOfferSignature(): void {
    if (
      this.browserDnsInstallOfferSignature === undefined &&
      this.context.globalState.get<string>(BROWSER_DNS_INSTALL_OFFER_SIGNATURE_KEY) === undefined
    ) {
      return;
    }

    this.browserDnsInstallOfferSignature = undefined;
    void this.context.globalState.update(BROWSER_DNS_INSTALL_OFFER_SIGNATURE_KEY, undefined);
  }

  /**
   * Restores Local DNS state an administrator approved earlier but macOS no
   * longer has, typically the lo0 aliases every restart removes while
   * `/etc/hosts` and `/etc/resolver` survive. Without its alias a browser URL
   * such as `https://name:<port>` still resolves, but the connection times out.
   *
   * The user chose (2026-11-30) to have startup open the administrator prompt
   * directly instead of waiting for a notification click. The prompt opens
   * only in the owner window, only on fresh root-owned drift (a failed lo0
   * probe is unknown, not missing), only when an earlier approval left
   * evidence on this Mac, and at most once per drift per boot. The attempt is
   * recorded before the prompt opens, so a cancelled prompt turns into a
   * warning with a repair action instead of reopening on every window reload.
   */
  private async repairBrowserDnsDriftAtStartup(): Promise<void> {
    this.browserDnsStartupRepairState = "running";
    let warningShown = false;
    try {
      if (process.platform !== "darwin" || !this.ownsControlPlaneLease) {
        return;
      }
      const records = this.buildBrowserDnsRecordsForCurrentSettings(this.registry.getSnapshot().networks);
      if (records.length === 0) {
        return;
      }

      const drift = await this.detectBrowserDnsPrivilegedDrift(records);
      const decision = decideBrowserDnsStartupRepair({
        drift,
        previouslyConfigured: hasBrowserDnsSetupEvidence(),
        bootTimeSeconds: readBootTimeSeconds(),
        lastAttempt: this.context.globalState.get<unknown>(BROWSER_DNS_STARTUP_REPAIR_ATTEMPT_KEY),
      });
      const driftDescription = describeBrowserDnsDrift(drift);
      devLog(
        "ts-browser-dns",
        `startup repair decision=${decision.kind === "offer" ? `offer:${decision.reason}` : decision.kind} drift=${drift.length}${driftDescription === undefined ? "" : ` (${driftDescription})`}`,
      );
      // Ownership may have moved while lo0 was probed; the new owner repairs instead.
      if (decision.kind !== "prompt" || !this.ownsControlPlaneLease) {
        return;
      }

      await this.context.globalState.update(BROWSER_DNS_STARTUP_REPAIR_ATTEMPT_KEY, decision.attempt);
      try {
        const status = await this.installBrowserDnsResolvers({
          triggerDescription: "Local DNS state changed since it was last approved",
        });
        vscode.window.setStatusBarMessage(
          `Port Manager restored Local DNS for ${status.installedCount}/${status.records.length} browser aliases.`,
          10_000,
        );
      } catch (error) {
        warningShown = true;
        void this.showBrowserDnsStartupRepairWarning(error, driftDescription, records[0]?.hostname);
      }
    } catch (error) {
      devLog("ts-browser-dns", `startup repair failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.browserDnsStartupRepairState = warningShown ? "handled" : "idle";
      if (!warningShown) {
        // Anything the prompt did not cover, such as first-time setup or a
        // drift this boot already prompted for, goes back to the notification.
        this.maybeOfferBrowserDnsResolverInstall();
      }
    }
  }

  /**
   * Explains a startup repair that did not finish and keeps one explicit way
   * to retry it. A cancelled or unanswered prompt is a choice, not a failure,
   * so it names the drift instead of quoting the osascript error.
   */
  private async showBrowserDnsStartupRepairWarning(
    error: unknown,
    driftDescription: string | undefined,
    exampleHostname: string | undefined,
  ): Promise<void> {
    const repairAction = "Repair Local DNS";
    const example = exampleHostname === undefined ? "" : ` such as "${exampleHostname}"`;
    const message = isAdministratorPromptDeclined(error)
      ? `Port Manager Local DNS still needs administrator approval${driftDescription === undefined ? "" : `: ${driftDescription}`}. Browser aliases${example} cannot connect until it is repaired.`
      : `Port Manager could not restore Local DNS: ${error instanceof Error ? error.message : String(error)}`;
    const selection = await vscode.window.showWarningMessage(message, repairAction);
    if (selection === repairAction) {
      void vscode.commands.executeCommand("portManager.repairLocalDns");
    }
  }

  /** Uses one durable snapshot for every publisher, including proxy and URL refreshes. */
  private syncBrowserDnsRecords(): readonly NetworkDnsRecord[] {
    const document = this.sharedNetworkStateStore.load();
    if (document !== undefined) {
      return this.syncBrowserDnsRecordsForNetworks(document.state.networks, document.revision, this.sharedNetworkStateStore.filePath);
    }
    return this.syncBrowserDnsRecordsForNetworks(this.registry.getSnapshot().networks);
  }

  /** Keeps encoded aliases paired with the revision of the document that supplied them. */
  private syncBrowserDnsRecordsForNetworks(
    networks: readonly LogicalNetwork[],
    revision?: string,
    sharedStatePath?: string,
  ): readonly NetworkDnsRecord[] {
    const records = buildBrowserDnsRecords(networks);
    this.queueBrowserDnsDaemonSync(encodeBrowserDnsSyncRecords(records), revision, sharedStatePath);
    if (process.platform === "darwin" && records.length > 0) {
      // Warm the shared lo0 alias cache off the event loop so synchronous
      // status reads (tree renders) almost never pay the ifconfig spawn.
      void readLoopbackAliasAddresses();
    }
    return records;
  }

  /**
   * Queues one daemon push of the full record set. Pushes are single-flight
   * and skipped while the daemon already holds identical records, so bursty
   * registry events from any number of windows collapse into one request.
   */
  private queueBrowserDnsDaemonSync(encodedRecords: string, revision?: string, sharedStatePath?: string): void {
    if (this.processService === undefined) {
      return;
    }

    const daemonIncarnation = this.getBrowserDnsDaemonIncarnation();
    if (
      browserDnsSyncSignature(encodedRecords, revision) === this.lastBrowserDnsPushSignature &&
      daemonIncarnation === this.lastBrowserDnsPushDaemonIncarnation &&
      this.getBrowserDnsRuntimeState().running
    ) {
      return;
    }

    this.browserDnsSyncCoordinator?.enqueue({
      records: encodedRecords,
      revision,
      sharedStatePath,
      signature: browserDnsSyncSignature(encodedRecords, revision),
      daemonIncarnation,
    });
  }

  /** Resolves a daemon fence rejection without rebuilding an unauthoritative registry snapshot. */
  private resolveRejectedBrowserDnsSync(rejected: BrowserDnsSyncBatch): RejectedResolution {
    const document = this.sharedNetworkStateStore.load();
    if (document === undefined) {
      return { kind: "drop" };
    }
    const records = encodeBrowserDnsSyncRecords(buildBrowserDnsRecords(document.state.networks));
    const signature = browserDnsSyncSignature(records, document.revision);
    if (
      signature === rejected.signature ||
      (signature === this.lastBrowserDnsPushSignature &&
        this.lastBrowserDnsPushDaemonIncarnation === this.getBrowserDnsDaemonIncarnation() &&
        this.getBrowserDnsRuntimeState().running)
    ) {
      return signature === rejected.signature ? { kind: "retry" } : { kind: "drop" };
    }
    return { kind: "replace", batch: { records, revision: document.revision, sharedStatePath: this.sharedNetworkStateStore.filePath, signature, daemonIncarnation: this.getBrowserDnsDaemonIncarnation() } };
  }

  /** Stable local provenance; heartbeat timestamps never change daemon identity. */
  private getBrowserDnsDaemonIncarnation(): string {
    const daemon = this.getDaemonStatus();
    return `${daemon.pid}\0${daemon.startedAt ?? ""}`;
  }

  private recordBrowserDnsSyncResult(batch: BrowserDnsSyncBatch, result: AgentBrowserDnsSyncResult): void {
    if (result.suspended || batch.daemonIncarnation !== this.getBrowserDnsDaemonIncarnation()) return;
    const previousRunning = this.getBrowserDnsRuntimeState().running;
    if (result.applied !== false) {
      this.lastBrowserDnsPushSignature = batch.signature;
      this.lastBrowserDnsPushDaemonIncarnation = batch.daemonIncarnation;
    }
    this.lastBrowserDnsSyncResult = { result, atMs: Date.now(), daemonIncarnation: batch.daemonIncarnation };
    if (previousRunning !== result.running) this.localChangeEvents.emit();
  }

  /** Awaits a fresh daemon push, for repair flows that must report truthfully. */
  private async flushBrowserDnsDaemonSync(): Promise<void> {
    this.lastBrowserDnsPushSignature = undefined;
    this.syncBrowserDnsRecords();
    await this.browserDnsSyncCoordinator?.flushPendingNow();
  }

  /**
   * The client observes both RPC health and heartbeats in arrival order. Explicit
   * health therefore wins over response timestamps: native heartbeats only have
   * second precision and cannot order a later failure against a healthy RPC.
   * Older snapshots without DNS health retain the same-incarnation RPC fallback.
   */
  private getBrowserDnsRuntimeState(): { readonly running: boolean; readonly port: number } {
    const daemon = this.getDaemonStatus();
    const daemonUpdatedAtMs = Date.parse(daemon.updatedAt);
    const lastSync = this.lastBrowserDnsSyncResult;
    const preferSyncResult =
      daemon.browserDnsRunning === undefined && lastSync !== undefined &&
      lastSync.daemonIncarnation === this.getBrowserDnsDaemonIncarnation() &&
      (Number.isNaN(daemonUpdatedAtMs) || lastSync.atMs >= daemonUpdatedAtMs);

    const running = preferSyncResult ? lastSync.result.running : daemon.browserDnsRunning === true;
    const port = (preferSyncResult ? lastSync.result.port : daemon.browserDnsPort) || browserDnsPort();
    return { running, port };
  }

  private buildBrowserDnsRecordsForCurrentSettings(networks: readonly LogicalNetwork[]): readonly NetworkDnsRecord[] {
    return buildBrowserDnsRecords(networks);
  }

  /** Lists saved binding presets without exposing mutable stored arrays. */
  listBindingPresets(): readonly BindingPresetSummary[] {
    return this.loadBindingPresets().map((preset) => ({
      id: preset.id,
      name: preset.name,
      exposureCount: preset.exposures.length,
      hostAccessCount: preset.hostAccessBindings.length,
      updatedAt: preset.updatedAt,
    }));
  }

  /** Subscribes to logical network state changes. */
  onDidChange(listener: () => void): DisposableLike {
    const registrySubscription = this.registry.onDidChange(listener);
    const localSubscription = this.localChangeEvents.subscribe(listener);

    return {
      dispose: () => {
        registrySubscription.dispose();
        localSubscription.dispose();
      },
    };
  }

  /** Creates a network row for the runtime adapter selected at creation time. */
  async createNetwork(name: string, runtimeKind?: NetworkRuntimeKind): Promise<LogicalNetwork> {
    if (!(await this.startControlPlaneOwnerIfAvailable())) {
      throw new Error("Another Port Manager window owns network control. Try the command from that window.");
    }

    const runtimes = this.registry.getSnapshot().runtimes;
    const selectedRuntimeKind = runtimeKind ?? runtimes.find(isContainerLevelRuntime)?.kind;

    if (selectedRuntimeKind === undefined) {
      throw new Error("No runtime adapter is available for logical network creation.");
    }

    const runtime = requireRuntime(runtimes, selectedRuntimeKind);
    requireContainerLevelRuntime(runtime);

    const network: LogicalNetwork = {
      id: allocateNetworkIdWithUniqueAddresses(
        [...this.registry.getSnapshot().networks.map(existing => existing.id), ...this.creatingNetworkIds],
        () => createId("network"),
      ),
      name,
      status: "running",
      runtimeKind: runtime.kind,
      createdAt: new Date().toISOString(),
    };

    this.creatingNetworkIds.add(network.id);
    let containerCreated = false;
    try {
      if (runtime.kind === "container") {
        await this.containerRuntime.createNetwork(network, readContainerRuntimeSettings());
        containerCreated = true;
      }
      return this.registry.addNetwork(network);
    } catch (error) {
      // A changed shared document can still reject admission after OS creation.
      // Release only the container created by this attempt, never another row.
      if (containerCreated) {
        await this.containerRuntime.removeNetwork(network.id).catch(() => undefined);
      }
      throw error;
    } finally {
      this.creatingNetworkIds.delete(network.id);
    }
  }

  /** Removes a network and closes any host exposures that belonged to it. */
  async removeNetwork(networkId: string): Promise<LogicalNetwork | undefined> {
    if (!(await this.startControlPlaneOwnerIfAvailable())) {
      throw new Error("Another Port Manager window owns network control. Try the command from that window.");
    }

    const snapshot = this.registry.getSnapshot();
    const network = snapshot.networks.find((item) => item.id === networkId);
    const exposures = snapshot.exposures.filter((exposure) => exposure.networkId === networkId);
    const composeAttachments = snapshot.composeAttachments.filter((attachment) => attachment.networkId === networkId);

    for (const exposure of exposures) {
      await this.closeHostExposureListener(exposure.id);
    }

    for (const attachment of composeAttachments) {
      await this.removeComposeAttachment(attachment.id);
    }

    if (network?.runtimeKind === "container") {
      await this.containerRuntime.removeNetwork(networkId).catch(() => undefined);
    }

    await this.removeManualTerminalAttachmentMarkersForNetwork(networkId).catch(() => undefined);

    const removedNetwork = this.registry.removeNetwork(networkId);
    if (removedNetwork !== undefined) {
      // A removed network cannot stay the host default. Its id would be ignored
      // anyway, but clearing it keeps the setting from naming something gone.
      const configuredHostDefault = readHostDefaultNetworkSetting();
      if (configuredHostDefault === removedNetwork.id || configuredHostDefault === removedNetwork.name) {
        await writeHostDefaultNetworkSetting(undefined).catch(() => undefined);
      }
      // Network removal is an explicit user gesture. Reconcile after the
      // registry mutation so a last-network removal can clear its PF rules.
      await this.syncBrowserNetworkProxies({ allowAdministratorPrompt: true }).catch(() => undefined);
    }
    return removedNetwork;
  }

  /** Refreshes VS Code and external OS terminal windows. */
  async refreshTerminals(options: BackgroundRefreshOptions = {}): Promise<readonly TerminalWindow[]> {
    if (!this.ownsControlPlaneLease) {
      if (options.force === true) {
        await this.startControlPlaneOwnerIfAvailable();
      }
      if (!this.ownsControlPlaneLease) {
        return this.registry.getSnapshot().terminalWindows;
      }
    }

    /*
     * Background discovery exists to keep visible terminal rows and live
     * attachments honest. With the sidebar hidden and nothing attached there is
     * no consumer, so the poll skips its process-table and AppleScript scans.
     * Command paths refresh in the foreground and are unaffected.
     */
    if (options.background === true && !this.hasBackgroundTerminalDiscoveryConsumers()) {
      return this.registry.getSnapshot().terminalWindows;
    }

    if (options.allowPlatformAutomation === true) {
      this.terminalPlatformAutomationQueued = true;
    }
    if (this.terminalRefreshInFlight !== undefined) {
      this.terminalRefreshQueued = true;
      return this.terminalRefreshInFlight;
    }

    this.terminalRefreshInFlight = this.refreshTerminalsSerially().finally(() => {
      this.terminalRefreshInFlight = undefined;
    });

    return this.terminalRefreshInFlight;
  }

  /** True when background terminal discovery has an observer or live state to maintain. */
  private hasBackgroundTerminalDiscoveryConsumers(): boolean {
    if (this.sidebarVisible || this.vscodeWindowTerminalBinding !== undefined) {
      return true;
    }

    if (this.terminalAttachmentMarkerRows.length > 0) {
      return true;
    }

    return this.registry.getSnapshot().attachments.length > 0;
  }

  /** Runs terminal refreshes sequentially while preserving one queued follow-up scan. */
  private async refreshTerminalsSerially(): Promise<readonly TerminalWindow[]> {
    let terminalWindows: readonly TerminalWindow[] = [];

    do {
      const allowPlatformAutomation = this.terminalPlatformAutomationQueued;
      this.terminalRefreshQueued = false;
      this.terminalPlatformAutomationQueued = false;
      terminalWindows = await this.refreshTerminalsExclusive({ allowPlatformAutomation });
    } while (this.terminalRefreshQueued || this.terminalPlatformAutomationQueued);

    return terminalWindows;
  }

  /** Reads terminal/process state once and reconciles hook marker files into attachments. */
  private async refreshTerminalsExclusive(
    options: Pick<BackgroundRefreshOptions, "allowPlatformAutomation"> = {},
  ): Promise<readonly TerminalWindow[]> {
    const processRows = await this.listProcessRowsForTerminalControl();
    const [vscodeCandidates, osCandidates] = await Promise.all([
      listVscodeTerminalCandidates(processRows),
      this.terminalCandidateProvider
        .list({ allowPlatformAutomation: options.allowPlatformAutomation })
        .catch(() => []),
    ]);
    const candidates = [...vscodeCandidates, ...osCandidates];
    this.registry.setTerminalCandidates(candidates);
    this.syncProcessAttachmentLiveness(processRows);
    await this.restoreMissingManualTerminalAttachmentMarkers(processRows).catch(() => undefined);
    await this.syncManualTerminalAttachmentMarkers(processRows).catch(() => undefined);

    return this.registry.getSnapshot().terminalWindows;
  }

  /** Refreshes Docker/Podman containers that publish host ports for easy attach. */
  async refreshContainerServices(
    options: BackgroundRefreshOptions = {},
  ): Promise<readonly ContainerServiceCandidate[]> {
    if (options.background === true && !this.ownsControlPlaneLease) {
      return this.registry.getSnapshot().containerServiceCandidates;
    }

    /*
     * Candidate discovery only feeds the sidebar and container-backed routing.
     * With the view hidden and no container features in use, background polling
     * would wake the Docker daemon for rows nobody reads. The view-visibility
     * handler forces one refresh the moment discovery gains a consumer again.
     */
    if (options.background === true && options.force !== true && !this.hasBackgroundContainerDiscoveryConsumers()) {
      return this.registry.getSnapshot().containerServiceCandidates;
    }

    if (
      options.background === true &&
      options.force !== true &&
      this.lastContainerServiceRefreshAtMs > 0 &&
      Date.now() - this.lastContainerServiceRefreshAtMs < this.backgroundContainerRefreshIntervalMs()
    ) {
      return this.registry.getSnapshot().containerServiceCandidates;
    }

    if (this.containerServiceRefreshInFlight !== undefined) {
      return this.containerServiceRefreshInFlight;
    }

    const releaseSharedRefresh =
      options.background === true && options.force !== true && options.sharedRefreshAcquired !== true
        ? tryAcquireSharedBackgroundContainerRefreshSlot(this.backgroundContainerRefreshIntervalMs())
        : undefined;

    if (
      options.background === true &&
      options.force !== true &&
      options.sharedRefreshAcquired !== true &&
      releaseSharedRefresh === undefined
    ) {
      return this.registry.getSnapshot().containerServiceCandidates;
    }

    this.containerServiceRefreshInFlight = this.refreshContainerServicesExclusive({
      ...options,
      sharedRefreshAcquired: options.sharedRefreshAcquired === true || releaseSharedRefresh !== undefined,
    }).finally(() => {
      this.containerServiceRefreshInFlight = undefined;
      releaseSharedRefresh?.();
    });

    return this.containerServiceRefreshInFlight;
  }

  /** True when container discovery results have a live consumer in this window. */
  private hasBackgroundContainerDiscoveryConsumers(): boolean {
    if (this.sidebarVisible) {
      return true;
    }

    const snapshot = this.registry.getSnapshot();
    return (
      snapshot.composeAttachments.some(isRestorableComposeAttachment) ||
      snapshot.networks.some((network) => network.runtimeKind === "container")
    );
  }

  /** Notifies the service of sidebar visibility so background discovery can idle with the view. */
  setSidebarVisible(visible: boolean): void {
    if (this.sidebarVisible === visible) {
      return;
    }

    this.sidebarVisible = visible;
    if (this.ownsControlPlaneLease) {
      this.syncContainerEventsWatcher();
    }
    if (visible && this.ownsControlPlaneLease) {
      // Catch the UI up immediately after discovery was idled while hidden.
      this.lastContainerServiceRefreshAtMs = 0;
      void this.refreshContainerServices({ force: true }).catch(() => []);
      this.notifyRoutingActivity({ refreshNow: true });
    }
  }

  /** Forces generated network routing artifacts to match durable state and live Compose endpoints. */
  async refreshNetworkRoutingState(): Promise<void> {
    await this.reconcileComposeAttachmentPublishedPorts({ force: true }).catch(() => undefined);
    await this.writeComposeProjectRoutingFile({ forceComposeOverrideRefresh: true }).catch(() => undefined);
    await this.writeTerminalNetworkSelectionFile().catch(() => undefined);
    await this.convergeDaemonAndRoutingState();
    await this.syncBrowserNetworkProxies({ allowAdministratorPrompt: true });
  }

  /** Runs one Docker/Podman discovery pass and records its refresh timestamp. */
  private async refreshContainerServicesExclusive(
    options: BackgroundRefreshOptions,
  ): Promise<readonly ContainerServiceCandidate[]> {
    const session = await this.getContainerDiscoverySession(readContainerRuntimeSettings(), options.discoverySessions);
    const candidates = session?.listCandidates() ?? [];

    this.lastContainerServiceRefreshAtMs = Date.now();
    this.registry.setBrokenContainers(session?.listBrokenContainers() ?? []);
    this.registry.setContainerServiceCandidates(candidates);
    return this.registry.getSnapshot().containerServiceCandidates;
  }

  /**
   * Force-removes containers the latest discovery reported as unlistable.
   *
   * Only ids present in the current broken list are accepted, so this path can
   * never delete a healthy container. Returns the ids that were removed and
   * the failures, then rediscovers services.
   */
  async removeBrokenContainers(
    containerIds: readonly string[],
  ): Promise<{ readonly removed: readonly string[]; readonly failed: ReadonlyArray<{ readonly id: string; readonly message: string }> }> {
    const known = this.registry.getSnapshot().brokenContainers ?? [];
    const removed: string[] = [];
    const failed: Array<{ id: string; message: string }> = [];

    for (const containerId of containerIds) {
      const target = known.find((container) => container.containerId === containerId);
      if (target === undefined) {
        failed.push({ id: containerId, message: "Not in the current broken container list." });
        continue;
      }

      try {
        await this.containerServiceDiscovery.removeContainer(target.runtime, target.containerId);
        removed.push(containerId);
      } catch (error) {
        failed.push({ id: containerId, message: error instanceof Error ? error.message : String(error) });
      }
    }

    await this.refreshContainerServices({ force: true }).catch(() => []);
    return { removed, failed };
  }

  /** Shares auto/explicit runtime projections within one generation, never across runtime events. */
  private async getContainerDiscoverySession(
    settings: ReturnType<typeof readContainerRuntimeSettings>,
    sessions = new Map<string, Promise<ContainerServiceDiscoverySession | undefined>>(),
  ): Promise<ContainerServiceDiscoverySession | undefined> {
    const key = settings.containerRuntime;
    let pending = sessions.get(key);
    if (pending === undefined) {
      pending = this.containerServiceDiscovery.createSession(settings).catch(() => undefined);
      sessions.set(key, pending);
    }
    const session = await pending;
    if (session !== undefined && !sessions.has(session.getRuntime())) {
      sessions.set(session.getRuntime(), pending);
    }
    return session;
  }

  /** Slow polling is safe only when the live stream covers every runtime this window consumes. */
  private backgroundContainerRefreshIntervalMs(): number {
    const runtime = this.containerEventsWatcher?.getRuntime();
    if (runtime === undefined) {
      return BACKGROUND_CONTAINER_REFRESH_INTERVAL_MS;
    }
    const settings = readContainerRuntimeSettings();
    const snapshot = this.registry.getSnapshot();
    const coversPreference = settings.containerRuntime === "auto" || settings.containerRuntime === runtime;
    const coversAttachments = snapshot.composeAttachments.filter(isRestorableComposeAttachment).every((attachment) => {
      const preference = containerRuntimeSettingsForAttachment(settings, attachment).containerRuntime;
      return preference === "auto" || preference === runtime;
    });
    const coversNamespaceHolders = !snapshot.networks.some((network) => network.runtimeKind === "container") ||
      this.containerRuntime.getDescriptor()?.id === runtime;
    return coversPreference && coversAttachments && coversNamespaceHolders
      ? EVENT_DRIVEN_CONTAINER_REFRESH_INTERVAL_MS
      : BACKGROUND_CONTAINER_REFRESH_INTERVAL_MS;
  }

  /** One shared slot and snapshot cover a complete poll, so discovery cannot throttle out route repair. */
  private async refreshBackgroundContainerState(): Promise<void> {
    const discoverCandidates = this.hasBackgroundContainerDiscoveryConsumers();
    const hasComposeRoutes = this.processService?.getSnapshot().processes.some((process) => process.source === "compose") === true;
    if (!this.ownsControlPlaneLease || (!discoverCandidates && !hasComposeRoutes)) {
      return;
    }
    if (this.backgroundContainerRefreshInFlight !== undefined) {
      return this.backgroundContainerRefreshInFlight;
    }
    const intervalMs = this.backgroundContainerRefreshIntervalMs();
    if (this.lastBackgroundContainerRefreshAtMs > 0 && Date.now() - this.lastBackgroundContainerRefreshAtMs < intervalMs) {
      return;
    }
    const release = tryAcquireSharedBackgroundContainerRefreshSlot(intervalMs);
    if (release === undefined) {
      return;
    }
    const options: BackgroundRefreshOptions = {
      background: true, force: true, sharedRefreshAcquired: true, discoverySessions: new Map(),
    };
    this.backgroundContainerRefreshInFlight = (async () => {
      if (discoverCandidates) {
        await this.refreshContainerServices(options).catch(() => []);
      }
      if (this.ownsControlPlaneLease) {
        await this.reconcileComposeAttachmentPublishedPorts(options).catch(() => undefined);
      }
    })().finally(() => {
      this.lastBackgroundContainerRefreshAtMs = Date.now();
      this.backgroundContainerRefreshInFlight = undefined;
      release();
    });
    return this.backgroundContainerRefreshInFlight;
  }

  /**
   * Attaches a terminal candidate to a network only after the selected runtime
   * can provide network-namespace same-port isolation. Recording logical-only
   * associations would let host bind conflicts leak into the product model.
   */
  attachTerminal(networkId: string, terminalPid: number): TerminalAttachment {
    requireNetwork(this.registry.getNetwork(networkId), networkId);
    void terminalPid;
    throw new Error("Logical networks attach terminal windows through runtime-specific terminal commands.");
  }

  /** Attaches a user-facing terminal window by resolving it to its root process. */
  async attachTerminalWindow(networkId: string, terminalWindowId: string): Promise<TerminalAttachment> {
    if (!(await this.startControlPlaneOwnerIfAvailable())) {
      throw new Error("Another Port Manager window owns terminal routing control. Try the command from that window.");
    }

    const network = requireNetwork(this.registry.getNetwork(networkId), networkId);
    const runtime = requireRuntime(this.registry.getSnapshot().runtimes, network.runtimeKind);
    requireContainerLevelRuntime(runtime);
    const terminalWindow = this.registry
      .getSnapshot()
      .terminalWindows.find((window) => window.id === terminalWindowId);

    if (terminalWindow === undefined) {
      throw new Error(`Unknown terminal window: ${terminalWindowId}`);
    }

    await this.ensureNetworkComposeRoutingArtifacts(networkId);



    if (runtime.kind === "container") {
      await this.containerRuntime.createNetwork(network, readContainerRuntimeSettings());
      const attachCommand = await this.containerRuntime.buildAttachCommand(network.id);
      const processRows = await this.listProcessRowsForTerminalControl();
      const sent = await sendCommandToTerminalWindow(
        terminalWindow,
        attachCommand,
        processRows,
        this.getTtyInputHelperPath(),
      );
      if (!sent) {
        throw new Error(`Could not send network namespace attach command to "${terminalWindow.title}".`);
      }
      this.scheduleTerminalWindowTitleRefresh(terminalWindow, network.name, processRows);
    } else if (runtime.kind === "nativeHelper") {
      const settings = readPortManagerSettings();
      if (shouldInjectTerminalHook(settings) && !usesLoopbackAddressOnlyRouting(settings)) {
        await this.processService?.start();
      }
      const result = await this.injectRoutingIntoTerminalWindow(terminalWindow.id, network.id, settings);

      if (!result.injected) {
        throw new Error(result.reason ?? `Could not attach "${terminalWindow.title}" with native socket routing.`);
      }
    }

    for (const attachment of this.registry.getSnapshot().attachments) {
      if (attachment.terminalWindowId === terminalWindow.id || attachment.rootPid === terminalWindow.rootPid) {
        this.registry.removeAttachment(attachment.id);
      }
    }

    const attachment = this.registry.addAttachment({
      id: createId("attachment"),
      networkId,
      rootPid: terminalWindow.rootPid,
      processGroupId: terminalWindow.processGroupId,
      terminalWindowId: terminalWindow.id,
      terminalTitle: terminalWindow.title,
      mode: "isolated",
      status: "attached",
      attachedAt: new Date().toISOString(),
    });
    await this.syncBrowserNetworkProxies({ allowAdministratorPrompt: true }).catch(() => undefined);
    return attachment;
  }

  /** Brings a discovered terminal window to the foreground when the platform exposes a focus route. */
  async revealTerminalWindow(terminalWindowId: string): Promise<boolean> {
    const terminalWindow = this.registry
      .getSnapshot()
      .terminalWindows.find((window) => window.id === terminalWindowId);

    if (terminalWindow === undefined) {
      throw new Error(`Unknown terminal window: ${terminalWindowId}`);
    }

    const processRows = await this.listProcessRowsForTerminalControl();
    return revealTerminalWindow(terminalWindow, processRows);
  }

  /**
   * Makes the current VS Code window/workspace default every new terminal to a
   * logical network. Existing VS Code terminals receive the normal attach script
   * best-effort because already-running shells cannot inherit env collection
   * changes retroactively.
   */
  async attachVscodeWindowTerminalsToNetwork(networkId: string): Promise<VscodeWindowTerminalAttachSummary> {
    await this.reloadSharedNetworkState();
    const network = requireNetwork(this.registry.getNetwork(networkId), networkId);
    const runtime = requireRuntime(this.registry.getSnapshot().runtimes, network.runtimeKind);
    requireNativeHelperRuntime(runtime);

    const settings = readPortManagerSettings();
    if (!settings.enabled) {
      throw new Error("Port Manager is disabled in settings.");
    }
    if (!shouldInjectTerminalHook(settings)) {
      throw new Error(`Native terminal routing is not supported on ${process.platform}.`);
    }

    await this.ensureTerminalRoutingHostReadyForNetwork(
      network,
      resolveTerminalLoopbackAddressRoutingMode(settings),
    );
    if (!usesLoopbackAddressOnlyRouting(settings) || this.shouldRunLogicalPortGatewayDaemon(settings)) {
      await this.processService?.start();
    }
    await this.ensureNetworkComposeRoutingArtifacts(networkId);
    const binding: VscodeWindowTerminalBinding = {
      id: "vscode-window",
      networkId,
      status: "attached",
      attachedAt: new Date().toISOString(),
      injectedTerminalCount: 0,
    };

    this.vscodeWindowTerminalBinding = binding;
    this.saveVscodeWindowTerminalBinding();
    this.applyVscodeWindowTerminalEnvironment();
    this.syncVscodeWindowProcessAttachment();

    let injectedTerminalCount: number;
    try {
      await this.guardedProfileUpdate;
      injectedTerminalCount = await this.injectRoutingIntoOpenVscodeTerminals(network, settings);
    }
    catch (error) {
      this.vscodeWindowTerminalBinding = { ...binding, status: "error", errorMessage: formatError(error) };
      this.saveVscodeWindowTerminalBinding();
      throw error;
    }
    const updatedBinding = {
      ...binding,
      injectedTerminalCount,
    };
    this.vscodeWindowTerminalBinding = updatedBinding;
    this.saveVscodeWindowTerminalBinding();
    await this.syncBrowserNetworkProxies({ allowAdministratorPrompt: true }).catch(() => undefined);
    this.localChangeEvents.emit();

    return {
      binding: updatedBinding,
      injectedTerminalCount,
    };
  }

  /** Clears the current VS Code window/workspace terminal default and resets open VS Code terminals. */
  async detachVscodeWindowTerminalsFromNetwork(): Promise<VscodeWindowTerminalDetachSummary> {
    const removedBinding = this.vscodeWindowTerminalBinding !== undefined;
    this.vscodeWindowTerminalBinding = undefined;
    this.saveVscodeWindowTerminalBinding();
    this.applyVscodeWindowTerminalEnvironment();
    await this.guardedProfileUpdate;
    this.syncVscodeWindowProcessAttachment();

    let detachedTerminalCount = 0;
    if (process.platform === "darwin") {
      for (const [terminal, owner] of [...this.guardedTerminals]) {
        await this.detachGuardedVscodeTerminal(terminal, owner.launch);
        detachedTerminalCount++;
      }
    }
    detachedTerminalCount += sendCommandToOpenVscodeTerminals(this.buildTerminalDetachScript());
    await this.refreshTerminals().catch(() => []);
    await this.syncBrowserNetworkProxies({ allowAdministratorPrompt: true }).catch(() => undefined);

    this.localChangeEvents.emit();
    return {
      removedBinding,
      detachedTerminalCount,
    };
  }

  /** Returns the native hook script that an external terminal owner can write to its shell stdin. */
  async createTerminalRoutingScript(networkId: string): Promise<string> {
    const network = requireNetwork(this.registry.getNetwork(networkId), networkId);
    const runtime = requireRuntime(this.registry.getSnapshot().runtimes, network.runtimeKind);
    requireNativeHelperRuntime(runtime);

    const settings = readPortManagerSettings();
    if (!settings.enabled) {
      throw new Error("Port Manager is disabled in settings.");
    }
    if (!shouldInjectTerminalHook(settings)) {
      throw new Error(`Native terminal routing is not supported on ${process.platform}.`);
    }

    if (!usesLoopbackAddressOnlyRouting(settings) || this.shouldRunLogicalPortGatewayDaemon(settings)) {
      await this.processService?.start();
    }
    // Existing Compose projections suffice to start the host shell. Reconcile
    // stale metadata in the owner refresh path instead of blocking every pm.
    return this.buildTerminalRoutingScript(network, settings);
  }

  /** Internal guarded-runtime fixture; normal commands keep the user's host shell. */
  async openGuardedNetworkTerminal(networkId: string, cwd?: string): Promise<vscode.Terminal> {
    const options = await this.prepareGuardedTerminalOptions(networkId, cwd);
    const terminal = vscode.window.createTerminal(options);
    try {
      await this.adoptGuardedTerminal(terminal);
      terminal.show();
      return terminal;
    } catch (error) {
      terminal.dispose();
      throw error;
    }
  }

  /** Prepares the internal guarded PTY fixture without contributing a default profile. */
  async prepareGuardedTerminalOptions(networkId: string, cwd?: string): Promise<vscode.TerminalOptions> {
    const launch = await this.prepareGuardedShell(networkId, cwd);
    const network = this.resolveGuardedNetwork(networkId);
    this.guardedRuntime!.beginTerminalHandoff(launch.id);
    this.pendingGuardedLaunches.set(launch.id, launch);
    return { name: `Port Manager: ${network.name}`, cwd: launch.cwd, shellPath: launch.shellPath,
      shellArgs: [...launch.shellArgs], env: { ...launch.env, PORT_MANAGER_GUARDED_SESSION_ID: launch.id },
      strictEnv: true, iconPath: new vscode.ThemeIcon("terminal") };
  }

  /** Resolves the window scope for internal guarded-runtime fixtures. */
  getGuardedDefaultNetworkId(): string | undefined {
    if (this.vscodeWindowTerminalBinding !== undefined) return this.vscodeWindowTerminalBinding.status === "attached"
      ? this.vscodeWindowTerminalBinding.networkId : undefined;
    return shouldUseGlobalNetworkTerminalEnvironment(readPortManagerSettings()) ? GLOBAL_LOGICAL_NETWORK_ID : undefined;
  }

  /** A canceled profile has not created a PTY; return only its unadopted reservation. */
  async cancelGuardedTerminalOptions(options: vscode.TerminalOptions): Promise<void> {
    const id = options.env?.PORT_MANAGER_GUARDED_SESSION_ID;
    if (typeof id !== "string" || !this.pendingGuardedLaunches.has(id)) return;
    this.pendingGuardedLaunches.delete(id);
    await this.guardedRuntime?.closeShell(id);
  }

  /** A switch creates a fresh policy/process and preserves the old terminal on startup failure. */
  async replaceGuardedTerminal(terminal: vscode.Terminal, networkId: string): Promise<vscode.Terminal> {
    const options = terminal.creationOptions;
    const cwd = "cwd" in options && typeof options.cwd === "string" ? options.cwd : undefined;
    const replacement = await this.openGuardedNetworkTerminal(networkId, cwd);
    const previous = this.guardedTerminals.get(terminal);
    if (previous !== undefined) {
      await this.guardedRuntime!.closeShell(previous.launch.id);
      this.registry.removeAttachment(`guarded-${previous.launch.id}`);
    }
    this.guardedTerminals.delete(terminal);
    terminal.dispose();
    return replacement;
  }

  private async adoptGuardedTerminal(terminal: vscode.Terminal): Promise<void> {
    const previous = this.guardedTerminals.get(terminal);
    if (previous !== undefined) return previous.ready;
    const options = terminal.creationOptions;
    const id = "env" in options ? options.env?.PORT_MANAGER_GUARDED_SESSION_ID : undefined;
    if (typeof id !== "string") return;
    const launch = this.pendingGuardedLaunches.get(id);
    if (launch === undefined) return;
    this.pendingGuardedLaunches.delete(id);
    const ready = (async () => {
      const pid = await terminal.processId;
      if (pid === undefined) throw new Error("Guarded terminal has no PTY supervisor PID.");
      await this.guardedRuntime!.adoptSupervisor(id, pid);
      const identity = await this.guardedRuntime!.waitReady(id);
      if (this.registry.getNetwork(launch.networkId) !== undefined) this.registry.addAttachment({ id: `guarded-${id}`,
        networkId: launch.networkId, rootPid: identity.pid, processGroupId: identity.pid, terminalWindowId: `vscode:${pid}`,
        terminalTitle: terminal.name, mode: "isolated", status: "attached", attachedAt: new Date().toISOString() });
      this.localChangeEvents.emit();
    })().catch(async error => {
      terminal.dispose();
      await this.guardedRuntime!.closeShell(id);
      throw error;
    });
    this.guardedTerminals.set(terminal, { launch, ready });
    await ready;
  }

  private async prepareGuardedShell(networkId: string, cwd?: string, externalMenu = false): Promise<NetworkShellLaunch> {
    const network = this.resolveGuardedNetwork(networkId);
    requireNativeHelperRuntime(requireRuntime(this.registry.getSnapshot().runtimes, network.runtimeKind));
    if (process.platform !== "darwin") throw new Error("Guarded host-runtime terminals currently require macOS.");
    const workspaceDirectories = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === "file").map(folder => folder.uri.fsPath);
    cwd ??= workspaceDirectories[0] ?? os.homedir();
    // An explicit external-terminal cwd is also a user-selected shared source
    // root; the controller may live in a different VS Code workspace.
    if (!workspaceDirectories.includes(cwd)) workspaceDirectories.unshift(cwd);
    const settings = readPortManagerSettings();
    await this.ensureTerminalRoutingHostReadyForNetwork(network, resolveTerminalLoopbackAddressRoutingMode(settings));
    // Guarded shells receive approved destinations directly in the broker
    // snapshot. Legacy Compose TSV/override recovery is not a prerequisite:
    // forcing Docker queries here can exceed the terminal startup deadline.
    const routes = await this.collectGuardedRoutes(networkId);
    const packageVersion = readPortManagerPackageVersion();
    // Older VS Code windows still refresh their shared legacy shim directory.
    // A guarded shell must keep the templates and native aliases of its owner.
    const shimBase = path.join(this.context.globalStorageUri.fsPath, "guarded-runtime", packageVersion ?? "unknown");
    const shimDirectory = prepareRuntimeShimLauncherDirectory(shimBase,
      this.context.asAbsolutePath(getAsdfShimLauncherRelativePath()), this.context.asAbsolutePath(getRuntimeCommandShimRelativePath()));
    const knownNetworks = [...this.registry.getSnapshot().networks];
    if (shouldUseGlobalNetworkTerminalEnvironment(settings) && !knownNetworks.some(item => item.id === GLOBAL_LOGICAL_NETWORK_ID)) {
      knownNetworks.unshift(this.resolveGuardedNetwork(GLOBAL_LOGICAL_NETWORK_ID));
    }
    return this.getGuardedRuntime().prepareShell({ id: network.id, name: network.name,
      loopbackHost: loopbackAddressForNetwork(networkId), workspaceDirectories, routes,
      knownNetworks,
      terminalMenu: externalMenu ? "host" : "vscode", packageVersion,
      bootstrapEnvironment: { ...(shimDirectory === undefined ? {} : { PATH: buildRuntimeShimPath(shimDirectory, process.env.PATH ?? ""),
        PORT_MANAGER_RUNTIME_SHIM_DIR: shimDirectory }), PORT_MANAGER_RUNTIME_SHIM_READY: "1" } }, cwd);
  }

  private resolveGuardedNetwork(networkId: string): LogicalNetwork {
    if (networkId === GLOBAL_LOGICAL_NETWORK_ID && shouldUseGlobalNetworkTerminalEnvironment(readPortManagerSettings())) {
      return { id: GLOBAL_LOGICAL_NETWORK_ID, name: "Global", status: "running", runtimeKind: "nativeHelper",
        createdAt: new Date(0).toISOString() };
    }
    return requireNetwork(this.registry.getNetwork(networkId), networkId);
  }

  private getGuardedRuntime(): MacosNetworkRuntime {
    if (this.guardedRuntime !== undefined) return this.guardedRuntime;
    const processService = this.processService;
    if (processService?.resolveProcessScope === undefined) throw new Error("Guarded terminal startup requires an authenticated native controller.");
    this.guardedRuntime = new MacosNetworkRuntime({ artifactDirectory: this.context.asAbsolutePath(path.join("media", "native")),
      resources: defaultProxyNetworkResources, agentSocketPath: getAgentSocketPath(),
      controllerTokenFilePath: getAgentControllerTokenPath(getAgentSocketPath()),
      ensureController: async () => {
        await processService.start();
        const daemon = processService.getSnapshot().daemon;
        if (daemon.authenticatesProcessScopes !== true || daemon.trustedQueryTools !== true) {
          throw new Error("Guarded terminal startup requires the native authenticated controller with trusted query tools.");
        }
      }, resolveScope: identity => processService.resolveProcessScope!(identity),
      readIdentity: pid => this.nativeProcessLookup.readProcessIdentity(pid),
      signalProcess: (identity, signal) => this.nativeProcessLookup.signalProcess(identity, signal),
      onShellClosed: id => {
        this.registry.removeAttachment(`guarded-${id}`);
        this.registry.removeAttachment(`external-guarded-${id}`);
        this.externalGuardedLaunches.delete(`external-guarded-${id}`);
        this.pendingGuardedLaunches.delete(id);
      }, onShellMenuRequested: id => this.showGuardedTerminalMenu(id) });
    return this.guardedRuntime;
  }

  private async ensureExternalTerminalControl(): Promise<void> {
    if (this.externalTerminalControl === undefined) {
      this.externalTerminalControl = new NetworkTerminalControl(path.join(os.homedir(), ".portmanager", "security", "terminal-control"), {
        prepare: (networkId, cwd) => this.prepareGuardedShell(networkId, cwd, true),
        observe: async launch => {
          const identity = await this.getGuardedRuntime().waitReady(launch.id);
          const details = await this.nativeProcessLookup.inspectProcess(identity.pid);
          const supervisor = details?.row?.parentPid;
          const parent = supervisor === undefined ? undefined : await this.nativeProcessLookup.inspectProcess(supervisor);
          const clientPid = parent?.row?.parentPid;
          const window = this.registry.getSnapshot().terminalWindows.find(row => row.rootPid === clientPid ||
            row.rootPid === identity.pid || row.rootPid === supervisor);
          const attachment = this.registry.addAttachment({ id: `external-guarded-${launch.id}`, networkId: launch.networkId,
            rootPid: identity.pid, processGroupId: identity.pid, terminalWindowId: window?.id,
            terminalTitle: window?.title ?? `Port Manager: ${launch.networkId}`, mode: "isolated", status: "attached",
            attachedAt: new Date().toISOString() });
          this.externalGuardedLaunches.set(attachment.id, launch);
        }, close: async id => {
          await this.guardedRuntime?.closeShell(id);
          this.externalGuardedLaunches.delete(`external-guarded-${id}`);
          this.registry.removeAttachment(`external-guarded-${id}`);
        },
      }, defaultProxyNetworkResources);
    }
    this.externalTerminalDescriptor = await this.externalTerminalControl.start();
  }

  /** The protected shell asks to open UI; only this picker supplies a scope. */
  private async showGuardedTerminalMenu(id: string): Promise<void> {
    const guarded = [...this.guardedTerminals].find(([, owner]) => owner.launch.id === id);
    if (guarded === undefined) return;
    const [terminal, owner] = guarded;
    const directory = owner.launch.env.ZDOTDIR!;
    for (const file of ["menu.command", "menu.output"]) await fs.rm(path.join(directory, file), { force: true });
    const networks = [...this.registry.getSnapshot().networks];
    if (shouldUseGlobalNetworkTerminalEnvironment(readPortManagerSettings()) && !networks.some(network => network.id === GLOBAL_LOGICAL_NETWORK_ID)) {
      networks.unshift(this.resolveGuardedNetwork(GLOBAL_LOGICAL_NETWORK_ID));
    }
    const selection = await vscode.window.showQuickPick([
      ...networks.map(network => ({ label: network.name,
        description: network.id === owner.launch.networkId ? "Current network" : network.id,
        networkId: network.id, action: "network" })),
      ...["current", "status", "version", "doctor", "routes", "repair", "clean", "help"].map(action => ({
        label: `pm ${action}`, description: "", networkId: "", action })),
      { label: "Detach", description: "Return to a host shell", networkId: "", action: "detach" },
    ], { title: "Port Manager", placeHolder: "Select a logical network for this terminal" });
    if (selection === undefined || this.guardedTerminals.get(terminal) !== owner) return;
    if (selection.action === "detach") await this.detachGuardedVscodeTerminal(terminal, owner.launch);
    else if (selection.action === "network") {
      if (selection.networkId !== owner.launch.networkId) await this.replaceGuardedTerminal(terminal, selection.networkId);
    } else if (selection.action === "repair") {
      await vscode.commands.executeCommand("portManager.fixStaleRouting");
    } else if (selection.action === "clean") {
      const output = await runHostMenuCommand("clean", owner.launch, undefined, true);
      if (this.guardedTerminals.get(terminal) === owner) writePrivateAtomic(path.join(directory, "menu.output"), output);
    } else {
      writePrivateAtomic(path.join(directory, "menu.command"), selection.action + "\n");
    }
  }

  private buildGuardedExternalCommand(networkId: string): string {
    const descriptor = this.externalTerminalDescriptor;
    if (descriptor === undefined) throw new Error("The protected terminal controller is not ready.");
    const cli = this.context.asAbsolutePath(path.join("out", "src", "cli", "portmanager-cli.js"));
    // env assignment contains paths, never the controller key or host secrets.
    return buildNetworkTerminalClientCommand(process.execPath, cli, descriptor.socketPath, descriptor.tokenFilePath, networkId);
  }

  /** Host fallback < attached Compose < authenticated active application route. */
  private collectGuardedRouteInputs(networkId: string): readonly NetworkRuntimeRoute[] {
    const routes = new Map<number, NetworkRuntimeRoute>();
    const snapshot = this.registry.getSnapshot();
    if (networkId !== GLOBAL_LOGICAL_NETWORK_ID && this.registry.getNetwork(networkId) === undefined) return [];
    for (const binding of snapshot.hostAccessBindings) {
      if (binding.networkId !== networkId || binding.status !== "active" || binding.protocol !== "tcp") continue;
      const host = binding.hostAddress === "localhost" ? "127.0.0.1" : binding.hostAddress;
      routes.set(binding.logicalPort, { port: binding.logicalPort, targetHost: host, targetPort: binding.hostPort });
    }
    for (const attachment of snapshot.composeAttachments) {
      if (attachment.networkId !== networkId || attachment.status !== "attached") continue;
      for (const port of attachment.ports) {
        if (port.protocol !== "tcp") continue;
        const host = port.actualHostAddress === "localhost" || port.actualHostAddress === "0.0.0.0" ? "127.0.0.1" : port.actualHostAddress;
        routes.set(port.logicalPort, { port: port.logicalPort, targetHost: host, targetPort: port.actualHostPort });
      }
    }
    for (const route of this.processService?.getSnapshot().routes ?? []) {
      if (route.networkId !== networkId || !isLiveListenRoute(route)) continue;
      routes.set(route.logicalPort, { port: route.logicalPort, targetHost: route.host, targetPort: route.actualPort });
    }
    return [...routes.values()];
  }

  private async collectGuardedRoutes(networkId: string): Promise<readonly NetworkRuntimeRoute[]> {
    for (;;) {
      const policy = this.guardedRoutePolicies.capture(networkId, this.collectGuardedRouteInputs(networkId), host => net.isIP(host) !== 0);
      const routes: NetworkRuntimeRoute[] = [];
      for (const input of policy.inputs) routes.push({ ...input,
        targetHost: net.isIP(input.targetHost) !== 0 ? input.targetHost : await defaultProxyNetworkResources.resolveListenHost(input.targetHost) });
      // Re-capture after the wait, including terminal preparation before the
      // runtime exists. Removed or changed authority invalidates the old token.
      this.guardedRoutePolicies.capture(networkId, this.collectGuardedRouteInputs(networkId), host => net.isIP(host) !== 0);
      if (this.guardedRoutePolicies.publish(policy, routes)) return routes;
    }
  }

  /** Publish known current authority atomically; resolve only the remaining coordinates. */
  private refreshGuardedRuntimeRoutes(): void {
    if (this.guardedRuntime === undefined) return;
    this.guardedRouteGeneration++;
    const ids = [...new Set(this.guardedRuntime.activeShells.map(shell => shell.networkId))];
    for (const id of ids) {
      const policy = this.guardedRoutePolicies.capture(id, this.collectGuardedRouteInputs(id), host => net.isIP(host) !== 0);
      this.guardedRuntime.updateRoutes(id, this.guardedRoutePolicies.currentRoutes(policy));
    }
    if (this.guardedRouteRefresh !== undefined) return;
    this.guardedRouteRefresh = (async () => {
      let observed: number;
      do {
        observed = this.guardedRouteGeneration;
        const currentIds = [...new Set(this.guardedRuntime!.activeShells.map(shell => shell.networkId))];
        for (const id of currentIds) {
          const routes = await this.collectGuardedRoutes(id);
          if (observed === this.guardedRouteGeneration) this.guardedRuntime?.updateRoutes(id, routes);
        }
      } while (observed !== this.guardedRouteGeneration && !this.browserProxyDisposed);
    })().catch(error => devLog("network-runtime", `route publication failed closed: ${formatError(error)}`))
      .finally(() => { this.guardedRouteRefresh = undefined; });
  }

  /** Returns the shell snippet that removes Port Manager routing variables from a custom terminal shell. */
  createTerminalDetachScript(): string {
    return this.buildTerminalDetachScript();
  }

  /** Detaches one terminal window from its logical network runtime. */
  async detachTerminal(attachmentId: string): Promise<TerminalAttachment | undefined> {
    const attachment = this.registry.getSnapshot().attachments.find((item) => item.id === attachmentId);

    if (attachment === undefined) {
      return undefined;
    }
    const guarded = [...this.guardedTerminals].find(([, owner]) => `guarded-${owner.launch.id}` === attachmentId);
    if (guarded !== undefined) {
      const [terminal, owner] = guarded;
      await this.detachGuardedVscodeTerminal(terminal, owner.launch);
      return attachment;
    }
    const external = this.externalGuardedLaunches.get(attachmentId);
    if (external !== undefined) {
      if (!(await this.externalTerminalControl!.detach(external.id))) throw new Error("External terminal controller is no longer available.");
      this.registry.removeAttachment(attachmentId);
      this.externalGuardedLaunches.delete(attachmentId);
      return attachment;
    }

    const network = this.registry.getNetwork(attachment.networkId);
    const terminalWindow =
      attachment.terminalWindowId === undefined
        ? undefined
        : this.registry.getSnapshot().terminalWindows.find((item) => item.id === attachment.terminalWindowId);

    if (terminalWindow !== undefined) {
      const processRows = await this.listProcessRowsForTerminalControl();
      if (network?.runtimeKind === "container") {
        await sendCommandToTerminalWindow(terminalWindow, "exit", processRows, this.getTtyInputHelperPath()).catch(
          () => false,
        );
        this.scheduleTerminalWindowTitleRefresh(terminalWindow, "detached", processRows);
      } else if (network?.runtimeKind === "nativeHelper") {
        await sendCommandToTerminalWindow(
          terminalWindow,
          this.buildTerminalDetachScript(),
          processRows,
          this.getTtyInputHelperPath(),
        ).catch(() => false);
      }
    }

    if (attachment.id.startsWith(MANUAL_TERMINAL_ATTACHMENT_ID_PREFIX) && terminalWindow !== undefined) {
      await this.removeManualTerminalAttachmentMarkersForTerminalWindow(terminalWindow).catch(() => undefined);
    }

    return this.registry.removeAttachment(attachmentId);
  }

  private async detachGuardedVscodeTerminal(terminal: vscode.Terminal, launch: NetworkShellLaunch): Promise<void> {
    await this.guardedRuntime!.closeShell(launch.id);
    this.guardedTerminals.delete(terminal);
    this.registry.removeAttachment(`guarded-${launch.id}`);
    const options = terminal.creationOptions;
    terminal.dispose();
    const environment = buildNodeRuntimeEnvironment();
    delete environment.ELECTRON_RUN_AS_NODE;
    vscode.window.createTerminal({ name: "Port Manager: detached", shellPath: process.env.SHELL ?? "/bin/zsh",
      cwd: "cwd" in options ? options.cwd : undefined, strictEnv: true, env: environment }).show();
  }

  /** True when a VS Code terminal already belongs to one logical network. */
  async isTerminalAttached(terminal: vscode.Terminal): Promise<boolean> {
    if (this.vscodeWindowTerminalBinding !== undefined) {
      void terminal;
      return true;
    }

    let processId: number | undefined;

    try {
      processId = await terminal.processId;
    } catch {
      processId = undefined;
    }

    return processId !== undefined && this.isTerminalProcessAttached(processId);
  }

  /** True when a process id maps to a tracked attached terminal root. */
  isTerminalProcessAttached(processId: number): boolean {
    return this.registry
      .getSnapshot()
      .attachments.some(
        (attachment) =>
          attachment.status === "attached" &&
          (attachment.rootPid === processId ||
            attachment.processGroupId === processId ||
            attachment.terminalWindowId === `vscode:${processId}`),
      );
  }

  /**
   * Associates an already-running local process with a logical network.
   *
   * This is intentionally weaker than terminal hook injection: it lets the
   * localhost logical router classify outgoing client connections from the
   * process, but it cannot retroactively rewrite already-loaded bind hooks.
   */
  async attachProcessToNetwork(networkId: string, pid: number, title?: string): Promise<TerminalAttachment> {
    requireNetwork(this.registry.getNetwork(networkId), networkId);
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error(`Invalid process id: ${pid}`);
    }

    const processRows = await this.processTableProvider.list().catch(() => []);
    const processRow = processRows.find((row) => row.pid === pid);
    const attachment: TerminalAttachment = {
      id: createProcessTerminalAttachmentId(networkId, pid),
      networkId,
      rootPid: pid,
      processGroupId: processRow?.processGroupId,
      terminalTitle: title?.trim() || `Process ${pid}`,
      mode: "logical",
      status: "attached",
      attachedAt: new Date().toISOString(),
      errorMessage:
        "Existing process attachment routes localhost clients only. Restart it from an attached terminal for bind isolation.",
    };

    for (const existing of this.registry.getSnapshot().attachments) {
      if (existing.rootPid === pid || existing.id === attachment.id) {
        this.registry.removeAttachment(existing.id);
      }
    }

    return this.registry.addAttachment(attachment);
  }

  /**
   * Mirrors the current VS Code extension-host PID into the process label registry.
   *
   * A VS Code window can act as a host-side client for processes in its selected
   * logical network even when the client socket is opened outside an integrated
   * terminal. Labeling this PID reuses the same routing model as explicit
   * process attachments.
   */
  private syncVscodeWindowProcessAttachment(): void {
    const attachmentId = createVscodeWindowProcessAttachmentId(process.pid);
    const binding = this.vscodeWindowTerminalBinding;
    const existing = this.registry.getSnapshot().attachments.find((attachment) => attachment.id === attachmentId);
    const settings = readPortManagerSettings();

    if (
      binding?.status !== "attached" ||
      !shouldInjectTerminalHook(settings) ||
      this.registry.getNetwork(binding.networkId) === undefined
    ) {
      if (existing !== undefined) {
        this.registry.removeAttachment(existing.id);
      }
      return;
    }

    const nextAttachment: TerminalAttachment = {
      id: attachmentId,
      networkId: binding.networkId,
      rootPid: process.pid,
      terminalWindowId: `vscode-window:${process.pid}`,
      terminalTitle: `VS Code Window: ${buildCurrentVsCodeWindowTitle()}`,
      mode: "logical",
      status: "attached",
      attachedAt: existing?.attachedAt ?? binding.attachedAt,
    };

    if (
      existing !== undefined &&
      existing.networkId === nextAttachment.networkId &&
      existing.rootPid === nextAttachment.rootPid &&
      existing.terminalWindowId === nextAttachment.terminalWindowId &&
      existing.terminalTitle === nextAttachment.terminalTitle &&
      existing.mode === nextAttachment.mode &&
      existing.status === nextAttachment.status &&
      existing.attachedAt === nextAttachment.attachedAt
    ) {
      return;
    }

    this.registry.addAttachment(nextAttachment);
  }

  /**
   * Injects routing variables into the selected terminal window's current shell.
   * The command affects only processes launched after the attach action, which
   * matches the pre-bind constraint of the native socket hook.
   */
  async injectRoutingIntoTerminalWindow(
    terminalWindowId: string,
    networkId: string,
    settings: PortManagerSettings,
    knownProcessRows?: readonly ProcessTableRow[],
  ): Promise<TerminalRoutingInjectionResult> {
    if (!this.ownsControlPlaneLease && !(await this.startControlPlaneOwnerIfAvailable())) {
      return { injected: false, reason: "Another Port Manager window owns terminal routing control." };
    }

    requireNetwork(this.registry.getNetwork(networkId), networkId);

    const terminalWindow = this.registry
      .getSnapshot()
      .terminalWindows.find((window) => window.id === terminalWindowId);

    if (terminalWindow === undefined) {
      throw new Error(`Unknown terminal window: ${terminalWindowId}`);
    }

    if (!settings.enabled) {
      return { injected: false, reason: "Port Manager is disabled in settings." };
    }

    if (!shouldInjectTerminalHook(settings)) {
      return {
        injected: false,
        reason: `Native terminal routing is not supported on ${process.platform}.`,
      };
    }

    const network = requireNetwork(this.registry.getNetwork(networkId), networkId);
    const script = this.buildTerminalRoutingScript(network, settings);
    const processRows = knownProcessRows ?? (await this.listProcessRowsForTerminalControl());
    if (await sendRoutingScriptToVscodeTerminal(terminalWindow, script, processRows)) {
      return { injected: true };
    }

    if (await sendRoutingScriptToExternalTerminalWindow(terminalWindow, script, this.getTtyInputHelperPath())) {
      return { injected: true };
    }

    return {
      injected: false,
      reason:
        terminalWindow.terminalId === undefined
          ? `Could not find a controllable terminal session for "${terminalWindow.title}".`
          : `Could not inject routing into "${terminalWindow.title}" via VS Code API, generic PTY input, Terminal.app, or iTerm2.`,
    };
  }

  /** Creates and opens a host TCP exposure through the concrete proxy runtime. */
  async createExposure(input: HostPortExposureInput): Promise<HostPortExposure> {
    if (!(await this.startControlPlaneOwnerIfAvailable())) {
      throw new Error("Another Port Manager window owns host exposure control. Try the command from that window.");
    }

    const network = requireNetwork(this.registry.getNetwork(input.networkId), input.networkId);
    const runtime = requireRuntime(this.registry.getSnapshot().runtimes, network.runtimeKind);

    if (!runtime.capabilities.supportsHostExposure) {
      throw new Error(`${runtime.name} does not support host port exposure.`);
    }

    ensureNoExposureConflict(this.registry.getSnapshot().exposures, input);

    const exposure: HostPortExposure = {
      id: createId("exposure"),
      networkId: input.networkId,
      hostAddress: input.hostAddress,
      hostPort: input.hostPort,
      targetAddress: input.targetAddress,
      targetPort: input.targetPort,
      protocol: "tcp",
      status: "opening",
      createdAt: new Date().toISOString(),
    };

    try {
      await this.openHostExposureListener(exposure);
      return this.registry.addExposure({
        ...exposure,
        status: "active",
      });
    } catch (error) {
      await this.closeHostExposureListener(exposure.id);
      throw new Error(`Failed to expose ${input.hostAddress}:${input.hostPort}: ${formatError(error)}`);
    }
  }

  /**
   * Opens the concrete listener for one exposure. Loopback TCP exposures ride
   * the protocol-sniffing browser proxy so `https://localhost:<port>` is
   * terminated with the dev certificate instead of raw-forwarding TLS bytes to
   * a plaintext upstream (the ERR_SSL_PROTOCOL_ERROR path); everything else
   * keeps the raw forwarder.
   */
  private async openHostExposureListener(exposure: HostPortExposure): Promise<void> {
    const browserEndpoint = buildHostExposureBrowserEndpoint(exposure);
    if (browserEndpoint === undefined) {
      await this.proxyManager.open(exposure);
      return;
    }

    const browserOwner = readBrowserNetworkProxyOwner();
    if (browserOwner?.pid !== process.pid && isActiveBrowserNetworkProxyOwner(browserOwner, Date.now())) {
      /*
       * The exposure row is shared immediately after this method returns. Its
       * elected browser data-plane owner consumes that registry change and opens
       * the listener; opening it locally as well would split endpoint ownership.
       */
      return;
    }

    this.browserProxyExposureByEndpointId.set(browserEndpoint.id, exposure);
    const activeEndpoint = await this.ensureBrowserNetworkProxyEndpointAsOwner(browserEndpoint);
    if (activeEndpoint === undefined) {
      this.browserProxyExposureByEndpointId.delete(browserEndpoint.id);
      throw new Error(`Could not listen on ${exposure.hostAddress}:${exposure.hostPort}. The port may be in use.`);
    }
  }

  /** Closes whichever listener implementation currently serves one exposure. */
  private async closeHostExposureListener(exposureId: string): Promise<void> {
    this.browserProxyExposureByEndpointId.delete(browserProxyExposureEndpointId(exposureId));
    await this.browserNetworkProxy.close(browserProxyExposureEndpointId(exposureId)).catch(() => undefined);
    await this.proxyManager.close(exposureId).catch(() => undefined);
  }

  /** Closes and removes one host exposure. */
  async removeExposure(exposureId: string): Promise<HostPortExposure | undefined> {
    if (!(await this.startControlPlaneOwnerIfAvailable())) {
      throw new Error("Another Port Manager window owns host exposure control. Try the command from that window.");
    }

    await this.closeHostExposureListener(exposureId);
    return this.registry.removeExposure(exposureId);
  }

  /** Returns one exposure row from the latest snapshot. */
  getExposure(exposureId: string): HostPortExposure | undefined {
    return this.registry.getSnapshot().exposures.find((exposure) => exposure.id === exposureId);
  }

  /** Creates a network-local logical port that forwards to a host-machine port. */
  createHostAccessBinding(input: HostAccessBindingInput): HostAccessBinding {
    requireNetwork(this.registry.getNetwork(input.networkId), input.networkId);
    ensureNoHostAccessConflict(this.registry.getSnapshot().hostAccessBindings, input);

    return this.registry.addHostAccessBinding({
      id: createId("host-access"),
      networkId: input.networkId,
      logicalPort: input.logicalPort,
      hostAddress: input.hostAddress,
      hostPort: input.hostPort,
      protocol: "tcp",
      status: "active",
      createdAt: new Date().toISOString(),
    });
  }

  /** Removes one network-to-host access binding. */
  removeHostAccessBinding(bindingId: string): HostAccessBinding | undefined {
    return this.registry.removeHostAccessBinding(bindingId);
  }

  /** Returns one network-to-host access binding from the latest snapshot. */
  getHostAccessBinding(bindingId: string): HostAccessBinding | undefined {
    return this.registry.getSnapshot().hostAccessBindings.find((binding) => binding.id === bindingId);
  }

  /**
   * Registers host-published compose service ports as network-local routes.
   *
   * Compose keeps running in Docker's own network, but attached terminal
   * clients see these endpoints as local logical-network services. When a
   * compose route exists for a named protocol port such as 15432, it shadows
   * the same host port; removing the attachment restores host fallback.
   */
  async attachComposePublishedPorts(input: ComposePublishedPortsInput): Promise<ComposeAttachment> {
    if (!(await this.startControlPlaneOwnerIfAvailable())) {
      throw new Error("Another Port Manager window owns Compose routing control. Try the command from that window.");
    }

    const network = requireNetwork(this.registry.getNetwork(input.networkId), input.networkId);
    if (this.processService === undefined) {
      throw new Error("Compose published ports require the Port Manager daemon.");
    }
    if (input.ports.length === 0) {
      throw new Error("At least one compose published port is required.");
    }
    if (input.composeMutation !== undefined && input.existingMutation !== undefined) {
      throw new Error("Compose attach cannot both mutate a project and reattach an existing clone.");
    }

    const workingDirectory = normalizeOptionalString(input.cwd);
    const attachment: ComposeAttachment = {
      id: createId("compose"),
      networkId: input.networkId,
      projectName: assertNonEmptyString(input.projectName, "Compose project name"),
      ...(input.runtime !== undefined ? { runtime: input.runtime } : {}),
      composeFiles: [...(input.composeFiles ?? [])],
      ...(workingDirectory !== undefined ? { workingDirectory } : {}),
      ports: input.ports.map(normalizeComposePublishedPort),
      status: "attached",
      attachedAt: new Date().toISOString(),
    };
    const existingAttachments = this.registry.getSnapshot().composeAttachments;
    const equivalentAttachment = findEquivalentComposeAttachment(existingAttachments, attachment, input);
    if (equivalentAttachment !== undefined) {
      const refreshedAttachment =
        equivalentAttachment.workingDirectory === undefined && attachment.workingDirectory !== undefined
          ? this.registry.updateComposeAttachment({
              ...equivalentAttachment,
              workingDirectory: attachment.workingDirectory,
            })
          : equivalentAttachment;
      await this.restoreComposeAttachmentOverrideBeforeRouting(refreshedAttachment, {
        force: input.composeMutation !== undefined || input.existingMutation !== undefined,
      });
      await this.convergeAfterComposeAttachmentChange([refreshedAttachment]);
      return this.getComposeAttachment(refreshedAttachment.id) ?? refreshedAttachment;
    }

    const conflict = findComposeRouteConflict(existingAttachments, attachment);
    if (conflict !== undefined) {
      throw new Error(formatComposeRouteConflictMessage(network, attachment, conflict));
    }
    const runtimeOwnerConflict = findRequestedComposeRuntimeOwnerConflict(existingAttachments, attachment, input);
    if (runtimeOwnerConflict !== undefined) {
      throw new Error(formatComposeRuntimeOwnerConflictMessage(runtimeOwnerConflict));
    }

    const registeredProcessIds: string[] = [];
    let registeredAttachment = attachment;
    let mutation: ComposePortMutationState | undefined;
    let mutationToRestoreOnError: ComposePortMutationState | undefined;

    try {
      if (input.composeMutation !== undefined) {
        const portSettings = readPortManagerSettings();
        const hiddenHostAddress = loopbackAddressForNetwork(network.id);
        const loopbackMode = resolveTerminalLoopbackAddressRoutingMode(portSettings);
        await this.ensureTerminalRoutingHostReadyForNetwork(network, loopbackMode);
        const mutationResult = await this.composePublishMutator.hidePublishedPorts({
          mode: input.composeMutation.mode,
          allowStatefulClone: input.composeMutation.allowStatefulClone,
          attachedProjectName: input.composeMutation.attachedProjectName,
          runtime: input.composeMutation.runtime,
          networkName: network.name,
          networkId: network.id,
          hiddenHostAddress,
          preservePublishedHostPorts: loopbackMode !== "high-port",
          originalProjectName: attachment.projectName,
          workingDirectory: input.composeMutation.workingDirectory ?? input.cwd,
          composeFiles: input.composeMutation.composeFiles ?? input.composeFiles ?? [],
          sourceContainerMappings: input.composeMutation.sourceContainerMappings,
          sourceClonedVolumes: input.composeMutation.sourceClonedVolumes,
          workspacePathMapping: input.composeMutation.workspacePathMapping,
          copyStoppedServices: input.composeMutation.copyStoppedServices,
          ports: attachment.ports,
        });

        mutation = mutationResult.state;
        mutationToRestoreOnError = mutation;
        await this.ensureComposeHiddenPublishHostsReady(mutation);
        registeredAttachment = {
          ...attachment,
          runtime: mutation.runtime,
          workingDirectory: mutation.workingDirectory ?? attachment.workingDirectory,
          composeFiles: mutation.composeFiles,
          ports: mutationResult.ports,
          mutation,
        };
      }
      if (input.existingMutation !== undefined) {
        await this.ensureComposeHiddenPublishHostsReady(input.existingMutation);
        const overrideFile = await this.composePublishMutator.restoreHiddenPortsOverride(input.existingMutation, {
          force: true,
          recoverToStorageDirectory: true,
        });
        mutation =
          overrideFile === input.existingMutation.overrideFile
            ? {
                ...input.existingMutation,
                composeFiles: splitGeneratedComposeRoutingFiles(input.existingMutation.composeFiles).composeFiles,
              }
            : {
                ...input.existingMutation,
                composeFiles: splitGeneratedComposeRoutingFiles(input.existingMutation.composeFiles).composeFiles,
                overrideFile,
              };
        registeredAttachment = {
          ...attachment,
          runtime: mutation.runtime,
          projectName: mutation.originalProjectName,
          workingDirectory: mutation.workingDirectory ?? attachment.workingDirectory,
          composeFiles: mutation.composeFiles,
          ports: mutation.hiddenPorts,
          mutation,
        };
      }

      registeredAttachment = this.registry.addComposeAttachment(registeredAttachment);
      const settings = readContainerRuntimeSettings();
      const livePorts = await this.containerServiceDiscovery
        .listLiveComposePublishedPorts(
          settings,
          composeRuntimeProjectName(registeredAttachment),
          registeredAttachment.composeFiles,
          registeredAttachment.ports,
        )
        .catch(() => registeredAttachment.ports);
      const ports = mergeComposePortsWithLiveRoutes(
        registeredAttachment.ports,
        await this.replaceComposeRouteProcesses(registeredAttachment, livePorts),
      );
      const syncedMutation = syncComposeMutationHiddenPorts(registeredAttachment.mutation, ports);
      for (const port of ports) {
        if (port.processId !== undefined) {
          registeredProcessIds.push(port.processId);
        }
      }

      const updatedAttachment = this.registry.updateComposeAttachment({
        ...registeredAttachment,
        ports,
        ...(syncedMutation !== undefined ? { mutation: syncedMutation } : {}),
      });
      await this.convergeAfterComposeAttachmentChange([updatedAttachment]);

      return updatedAttachment;
    } catch (error) {
      for (const processId of registeredProcessIds) {
        await this.processService.removeProcess(processId).catch(() => undefined);
      }
      if (mutation !== undefined) {
        if (mutationToRestoreOnError !== undefined) {
          await this.composePublishMutator.restorePublishedPorts(mutationToRestoreOnError).catch(() => undefined);
        }
      }
      this.registry.removeComposeAttachment(attachment.id);
      throw error;
    }
  }

  /**
   * Detaches a compose attachment from Port Manager routing without mutating
   * Docker/Podman state. Hidden clone projects and standalone containers keep
   * running exactly as they are; only daemon route rows and registry state are
   * released so the logical network no longer owns those ports.
   */
  async detachComposeAttachment(attachmentId: string): Promise<ComposeAttachment | undefined> {
    if (!(await this.startControlPlaneOwnerIfAvailable())) {
      throw new Error("Another Port Manager window owns Compose routing control. Try the command from that window.");
    }

    const attachment = this.registry
      .getSnapshot()
      .composeAttachments.find((candidate) => candidate.id === attachmentId);

    if (attachment === undefined) {
      return undefined;
    }

    const removedAttachment = this.registry.removeComposeAttachment(attachmentId);
    await this.removeComposeRouteProcesses(attachment, attachment.ports);
    await this.convergeAfterComposeAttachmentRemoval([attachment.networkId]);
    return removedAttachment;
  }

  /** Removes a compose route attachment and restores Docker/Podman state when Port Manager mutated it. */
  async removeComposeAttachment(attachmentId: string): Promise<ComposeAttachment | undefined> {
    if (!(await this.startControlPlaneOwnerIfAvailable())) {
      throw new Error("Another Port Manager window owns Compose routing control. Try the command from that window.");
    }

    const attachment = this.registry
      .getSnapshot()
      .composeAttachments.find((candidate) => candidate.id === attachmentId);

    if (attachment === undefined) {
      return undefined;
    }

    let attachmentToRemove = attachment;
    if (attachment.mutation !== undefined) {
      try {
        await this.ensureComposeHiddenPublishHostsReady(attachment.mutation);
        const overrideFile = await this.composePublishMutator.restoreHiddenPortsOverride(attachment.mutation, {
          force: true,
          recoverToStorageDirectory: true,
        });
        const mutation = {
          ...attachment.mutation,
          composeFiles: splitGeneratedComposeRoutingFiles(attachment.mutation.composeFiles).composeFiles,
          overrideFile,
        };
        attachmentToRemove = this.registry.updateComposeAttachment({
          ...attachment,
          composeFiles: mutation.composeFiles,
          mutation,
          status: "attached",
          errorMessage: undefined,
        });
        await this.composePublishMutator.restorePublishedPorts(mutation);
      } catch (error) {
        this.registry.updateComposeAttachment({
          ...attachmentToRemove,
          status: "error",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    }

    const removedAttachment = this.registry.removeComposeAttachment(attachmentId);
    await this.removeComposeRouteProcesses(attachmentToRemove, attachmentToRemove.ports);
    await this.convergeAfterComposeAttachmentRemoval([attachmentToRemove.networkId]);
    return removedAttachment;
  }

  /** Returns one compose attachment from the latest snapshot. */
  getComposeAttachment(attachmentId: string): ComposeAttachment | undefined {
    return this.registry.getSnapshot().composeAttachments.find((attachment) => attachment.id === attachmentId);
  }

  /**
   * Copies a Compose attachment into another logical network. When Compose
   * runtime metadata is available this creates a separate hidden Compose
   * project, including stopped services; older route-only rows fall back to
   * sharing the currently published endpoints.
   */
  async copyComposeAttachment(input: ComposeAttachmentCopyInput): Promise<ComposeAttachment | undefined> {
    if (!(await this.startControlPlaneOwnerIfAvailable())) {
      throw new Error("Another Port Manager window owns Compose routing control. Try the command from that window.");
    }

    const source = this.getComposeAttachment(input.attachmentId);
    if (source === undefined) {
      return undefined;
    }

    if (source.status !== "attached") {
      throw new Error(`Only attached Compose routes can be copied. "${source.projectName}" is ${source.status}.`);
    }

    const network = requireNetwork(this.registry.getNetwork(input.networkId), input.networkId);
    if (source.networkId === network.id) {
      throw new Error(`"${composeRuntimeProjectName(source)}" is already attached to "${network.name}". Choose another logical network.`);
    }

    const composeFiles = input.composeFiles ?? composeRouteCopyFiles(source);
    const runtime = source.runtime ?? source.mutation?.runtime;
    const cwd =
      input.workingDirectory ??
      composeAttachmentWorkingDirectory(source) ??
      composeWorkingDirectoryFromFiles(composeFiles) ??
      process.cwd();
    if (runtime !== undefined && composeFiles.length > 0) {
      return this.attachComposePublishedPorts({
        networkId: network.id,
        projectName: composeRuntimeProjectName(source),
        runtime,
        cwd,
        composeFiles,
        composeMutation: {
          mode: "copy",
          allowStatefulClone: true,
          runtime,
          workingDirectory: cwd,
          composeFiles,
          copyStoppedServices: true,
          ...(source.mutation?.containerMappings !== undefined
            ? { sourceContainerMappings: source.mutation.containerMappings }
            : {}),
          ...(source.mutation?.clonedVolumes !== undefined
            ? { sourceClonedVolumes: source.mutation.clonedVolumes }
            : {}),
          ...(input.workspacePathMapping !== undefined
            ? { workspacePathMapping: input.workspacePathMapping }
            : {}),
        },
        ports: source.ports.map(dropComposeProcessId),
      });
    }

    return this.attachComposePublishedPorts({
      networkId: network.id,
      projectName: composeRuntimeProjectName(source),
      runtime,
      cwd,
      composeFiles,
      ports: source.ports.map(dropComposeProcessId),
    });
  }

  /** Renames the real hidden Compose project backing a cloned attachment. */
  async renameComposeAttachment(
    attachmentId: string,
    attachedProjectName: string,
  ): Promise<ComposeAttachment | undefined> {
    if (!(await this.startControlPlaneOwnerIfAvailable())) {
      throw new Error("Another Port Manager window owns Compose routing control. Try the command from that window.");
    }

    if (this.processService === undefined) {
      throw new Error("Compose project rename requires the Port Manager daemon.");
    }

    const attachment = this.getComposeAttachment(attachmentId);
    if (attachment === undefined) {
      return undefined;
    }

    const mutation = attachment.mutation;
    if (mutation === undefined || mutation.mode !== "clone") {
      throw new Error("Only cloned Compose attachments can change the Compose project name.");
    }

    try {
      await this.ensureComposeHiddenPublishHostsReady(mutation);
      const mutationResult = await this.composePublishMutator.renameAttachedProject(
        mutation,
        attachedProjectName,
      );
      const nextAttachment = {
        ...attachment,
        projectName: mutationResult.state.attachedProjectName,
        composeFiles: mutationResult.state.composeFiles,
        ports: mutationResult.ports.map(dropComposeProcessId),
        mutation: mutationResult.state,
        status: "attached",
        errorMessage: undefined,
      } satisfies ComposeAttachment;
      const settings = readContainerRuntimeSettings();
      const livePorts = await this.containerServiceDiscovery
        .listLiveComposePublishedPorts(
          settings,
          composeRuntimeProjectName(nextAttachment),
          nextAttachment.composeFiles,
          nextAttachment.ports,
        )
        .catch(() => nextAttachment.ports);
      const ports = mergeComposePortsWithLiveRoutes(
        nextAttachment.ports,
        await this.replaceComposeRouteProcesses(nextAttachment, livePorts),
      );
      const syncedMutation = syncComposeMutationHiddenPorts(nextAttachment.mutation, ports);
      const updatedAttachment = this.registry.updateComposeAttachment({
        ...nextAttachment,
        ports,
        ...(syncedMutation !== undefined ? { mutation: syncedMutation } : {}),
      });
      void this.syncLogicalPortRouters();

      return this.getComposeAttachment(attachmentId) ?? updatedAttachment;
    } catch (error) {
      this.registry.updateComposeAttachment({
        ...attachment,
        status: "error",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /** Captures the selected network's bindings as a reusable preset. */
  saveBindingPreset(name: string, networkId: string): BindingPresetSummary {
    requireNetwork(this.registry.getNetwork(networkId), networkId);
    const snapshot = this.registry.getSnapshot();
    const now = new Date().toISOString();
    const preset: BindingPreset = {
      id: createId("binding-preset"),
      name,
      exposures: snapshot.exposures
        .filter((exposure) => exposure.networkId === networkId && exposure.protocol === "tcp")
        .map((exposure) => ({
          hostAddress: exposure.hostAddress,
          hostPort: exposure.hostPort,
          targetAddress: exposure.targetAddress,
          targetPort: exposure.targetPort,
        })),
      hostAccessBindings: snapshot.hostAccessBindings
        .filter((binding) => binding.networkId === networkId && binding.protocol === "tcp")
        .map((binding) => ({
          logicalPort: binding.logicalPort,
          hostAddress: binding.hostAddress,
          hostPort: binding.hostPort,
        })),
      createdAt: now,
      updatedAt: now,
    };
    const presets = this.loadBindingPresets().filter((item) => item.name !== name);

    this.saveBindingPresets([...presets, preset]);
    return {
      id: preset.id,
      name: preset.name,
      exposureCount: preset.exposures.length,
      hostAccessCount: preset.hostAccessBindings.length,
      updatedAt: preset.updatedAt,
    };
  }

  /** Applies a saved binding preset to the selected logical network. */
  async applyBindingPreset(presetId: string, networkId: string): Promise<BindingPresetSummary> {
    requireNetwork(this.registry.getNetwork(networkId), networkId);
    const preset = this.loadBindingPresets().find((item) => item.id === presetId);

    if (preset === undefined) {
      throw new Error(`Unknown binding preset: ${presetId}`);
    }

    for (const binding of preset.hostAccessBindings) {
      if (this.hasEquivalentHostAccessBinding(networkId, binding)) {
        continue;
      }

      this.createHostAccessBinding({
        networkId,
        logicalPort: binding.logicalPort,
        hostAddress: binding.hostAddress,
        hostPort: binding.hostPort,
      });
    }

    for (const exposure of preset.exposures) {
      if (this.hasEquivalentHostExposure(networkId, exposure)) {
        continue;
      }

      await this.createExposure({
        networkId,
        hostAddress: exposure.hostAddress,
        hostPort: exposure.hostPort,
        targetAddress: exposure.targetAddress,
        targetPort: exposure.targetPort,
      });
    }

    return {
      id: preset.id,
      name: preset.name,
      exposureCount: preset.exposures.length,
      hostAccessCount: preset.hostAccessBindings.length,
      updatedAt: preset.updatedAt,
    };
  }

  /** Sends native detach settings to one terminal and removes tracked attachments. */
  async resetTerminalNetworkSettings(terminalWindowId: string): Promise<number> {
    const snapshot = this.registry.getSnapshot();
    const terminalWindow = snapshot.terminalWindows.find((item) => item.id === terminalWindowId);

    if (terminalWindow === undefined) {
      throw new Error(`Unknown terminal window: ${terminalWindowId}`);
    }

    const relatedAttachments = snapshot.attachments.filter((attachment) => attachment.terminalWindowId === terminalWindowId);
    if (process.platform === "darwin" && relatedAttachments.some(row => row.id.startsWith("guarded-") || row.id.startsWith("external-guarded-"))) {
      for (const attachment of relatedAttachments) await this.detachTerminal(attachment.id);
      return relatedAttachments.length;
    }
    const shouldExitContainerShell = relatedAttachments.some(
      (attachment) => this.registry.getNetwork(attachment.networkId)?.runtimeKind === "container",
    );
    const resetCommand = shouldExitContainerShell ? "exit" : this.buildTerminalDetachScript();
    const processRows = await this.listProcessRowsForTerminalControl();

    await sendCommandToTerminalWindow(
      terminalWindow,
      resetCommand,
      processRows,
      this.getTtyInputHelperPath(),
    ).catch(() => false);
    await this.removeManualTerminalAttachmentMarkersForTerminalWindow(terminalWindow).catch(() => undefined);

    let removedCount = 0;
    for (const attachment of relatedAttachments) {
      this.registry.removeAttachment(attachment.id);
      removedCount++;
    }

    return removedCount;
  }

  /** Resets Port Manager routing environment in every discovered terminal. */
  async resetAllTerminalNetworkSettings(): Promise<TerminalNetworkResetSummary> {
    await this.refreshTerminals().catch(() => []);

    const terminalWindows = this.registry.getSnapshot().terminalWindows;
    let removedAttachmentCount = 0;

    for (const terminalWindow of terminalWindows) {
      removedAttachmentCount += await this.resetTerminalNetworkSettings(terminalWindow.id).catch(() => 0);
    }

    for (const attachment of this.registry.getSnapshot().attachments) {
      this.registry.removeAttachment(attachment.id);
      removedAttachmentCount++;
    }

    await this.detachVscodeWindowTerminalsFromNetwork().catch(() => undefined);
    await this.clearManualTerminalAttachmentMarkers().catch(() => undefined);

    return {
      terminalCount: terminalWindows.length,
      removedAttachmentCount,
    };
  }

  /**
   * Removes generated routing cache files and immediately rehydrates durable
   * attachment state. This is a recovery path for stale route JSON/TSV files;
   * it intentionally does not mutate Docker containers, volumes, or overrides.
   */
  async clearRoutingFiles(): Promise<RoutingFileCleanupSummary> {
    const cleanupPaths = await this.collectRoutingFileCleanupPaths();
    const attachments = this.registry
      .getSnapshot()
      .composeAttachments.filter(isRestorableComposeAttachment);

    /*
     * Prove that live listener state can be recovered before deleting the last
     * usable route shards. A missing/denied lsof now aborts here and leaves all
     * existing files untouched instead of turning a stale route into an outage.
     */
    await this.ensureCurrentProcessDaemon({ refreshAfterRestart: false });
    await this.ensureDaemonRouteTablesMaterialized({ force: true });

    const summary = await removeRoutingFilePaths(cleanupPaths);
    return this.rehydrateRoutingFiles(summary, attachments, { daemonRoutingAlreadyRepaired: true });
  }

  /**
   * Removes every file under the extension globalStorage directory, then writes
   * the current in-memory durable state and disposable route files back out.
   *
   * This is intentionally stronger than stale-route cleanup. It is useful after
   * manual extension reinstall tests, but it must immediately persist the current
   * registry snapshot so the next extension host does not boot empty.
   */
  async clearGlobalStorageFiles(): Promise<RoutingFileCleanupSummary> {
    const cleanupPaths = await this.collectGlobalStorageCleanupPaths();
    const summary = await removeFileSystemPaths(cleanupPaths, { recursive: true });
    const attachments = this.registry
      .getSnapshot()
      .composeAttachments.filter(isRestorableComposeAttachment);

    await fs.mkdir(this.context.globalStorageUri.fsPath, { recursive: true });
    await fs.mkdir(this.getTerminalAttachmentMarkerDirectoryPath(), { recursive: true }).catch(() => undefined);
    this.saveState({ force: true });

    return this.rehydrateRoutingFiles(summary, attachments, { forceComposeOverrideRefresh: true });
  }

  /**
   * Removes only generated route/cache files scoped to one logical network.
   *
   * Docker state and durable registry rows are preserved. The network's compose
   * routes are rehydrated immediately so attached clones stay reachable after a
   * stale TSV/JSON cleanup.
   */
  async clearNetworkRoutingFiles(networkId: string): Promise<RoutingFileCleanupSummary> {
    const network = this.registry.getNetwork(networkId);
    if (network === undefined) {
      throw new Error(`Unknown logical network: ${networkId}`);
    }

    const cleanupPaths = await this.collectNetworkRoutingFileCleanupPaths(network.id);
    const summary = await removeRoutingFilePaths(cleanupPaths);
    const markerSummary = await this.clearManualTerminalAttachmentMarkersForNetwork(network.id);

    return this.rehydrateRoutingFiles(
      {
        removedFileCount: summary.removedFileCount + markerSummary.removedFileCount,
        failedFileCount: summary.failedFileCount + markerSummary.failedFileCount,
      },
      this.registry
        .getSnapshot()
        .composeAttachments.filter(
          (attachment) => attachment.networkId === network.id && isRestorableComposeAttachment(attachment),
        ),
    );
  }

  /**
   * User-triggered repair path for stale daemon/routes/terminal marker drift.
   *
   * Only generated control-plane files are deleted. Durable network bindings,
   * Compose clone state, containers, and volumes are preserved, then runtime
   * files and daemon rows are rebuilt from the current registry snapshot.
   */
  async fixStaleRouting(): Promise<StaleRoutingRepairSummary> {
    if (this.staleRoutingRepairInFlight !== undefined) {
      return this.staleRoutingRepairInFlight;
    }

    this.staleRoutingRepairInFlight = this.fixStaleRoutingExclusive().finally(() => {
      this.staleRoutingRepairInFlight = undefined;
    });
    return this.staleRoutingRepairInFlight;
  }

  /** Runs one repair generation without event-driven writers racing cleanup. */
  private async fixStaleRoutingExclusive(): Promise<StaleRoutingRepairSummary> {
    this.suppressRoutingRepairSideEffects = true;
    try {
      const beforeDaemon = this.getDaemonStatus();
      /*
       * Do not probe or write into live terminals on this route-file repair
       * path. Surviving shells retain their hook environment, while a foreground
       * app may interpret injected shell syntax as application input.
       */
      const terminalCount = this.registry.getSnapshot().terminalWindows.length;
      /* A writer triggered just before repair suppression may still be draining.
       * Let its serialized generation finish before deleting the same files. */
      await Promise.all([
        this.composeProjectRoutingWriteInFlight?.catch(() => undefined) ?? Promise.resolve(),
        this.terminalNetworkSelectionWriteInFlight?.catch(() => undefined) ?? Promise.resolve(),
      ]);
      /*
       * clearRoutingFiles performs one complete repair pass. Keeping the command
       * on that single path avoids repeating Docker discovery, Compose override
       * generation, daemon scans, proxy sync, and terminal injection.
       */
      const cleanupSummary = await this.clearRoutingFiles();

      const afterDaemon = this.getDaemonStatus();
      const daemonRestarted =
        afterDaemon.restartRequired !== true &&
        ((beforeDaemon.pid > 0 && afterDaemon.pid > 0 && afterDaemon.pid !== beforeDaemon.pid) ||
          (beforeDaemon.restartRequired === true &&
            (beforeDaemon.pid <= 0 || afterDaemon.versionStatus === "current")));

      return {
        ...cleanupSummary,
        staleDaemonDetected: beforeDaemon.restartRequired === true,
        daemonRestarted,
        removedMarkerCount: 0,
        terminalCount,
        routeCount: this.getAgentSnapshot().routes.length,
      };
    } finally {
      this.suppressRoutingRepairSideEffects = false;
    }
  }

  /** Releases listeners and event subscriptions. */
  dispose(): void {
    if (this.disposal !== undefined) return;
    const guardedDisposal = (async () => {
      await this.externalTerminalControl?.dispose();
      await this.guardedRuntime?.dispose();
      this.guardedRoutePolicies.clear();
    })();
    this.pendingGuardedLaunches.clear();
    this.browserProxyDisposed = true;
    this.browserProxyProcessCommandTextInFlight.clear();
    this.browserProxyProcessCommandTextCache.clear();
    this.browserDnsSyncCoordinator?.dispose();
    this.browserProxyRouteTableWatcher.dispose();
    if (this.ownerLeaseHeartbeatTimer !== undefined) {
      clearInterval(this.ownerLeaseHeartbeatTimer);
      this.ownerLeaseHeartbeatTimer = undefined;
    }
    if (this.routingSignalRefreshTimer !== undefined) {
      clearTimeout(this.routingSignalRefreshTimer);
      this.routingSignalRefreshTimer = undefined;
    }
    if (this.terminalAttachmentMarkerPollTimer !== undefined) {
      clearTimeout(this.terminalAttachmentMarkerPollTimer);
      this.terminalAttachmentMarkerPollTimer = undefined;
    }
    if (this.terminalAttachmentRefreshTimer !== undefined) {
      clearTimeout(this.terminalAttachmentRefreshTimer);
      this.terminalAttachmentRefreshTimer = undefined;
    }
    this.stopComposeRoutingFreshnessHeartbeat();
    this.stopContainerEventsWatcher();
    if (this.ownerLeaseHandoffRetryTimer !== undefined) {
      clearTimeout(this.ownerLeaseHandoffRetryTimer);
      this.ownerLeaseHandoffRetryTimer = undefined;
    }
    for (const disposable of this.controlPlaneOwnerDisposables.splice(0)) {
      disposable.dispose();
    }

    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }

    // Fence queued reconciliation before listener managers begin their terminal
    // disposal. Lease release itself still checks the on-disk PID below.
    this.ownsControlPlaneLease = false;
    this.ownsLogicalRouterLease = false;
    this.ownsBrowserNetworkProxyLease = false;
    this.sharedNetworkRoutingRefreshQueued = false;
    this.sharedNetworkComposeRefreshNetworkIds.clear();
    this.logicalRouterOwnershipGeneration += 1;
    this.browserNetworkProxyOwnershipGeneration += 1;
    this.registry.dispose();
    this.localChangeEvents.clear();
    const proxyDisposals = [this.proxyManager.dispose(), this.hostGatewayProxy.dispose(), this.browserNetworkProxy.dispose()];
    this.logicalPortRouter.dispose();
    this.processTracker.dispose();
    releaseControlPlaneOwnerLease();
    releaseLogicalRouterOwnerLease();
    releaseBrowserNetworkProxyOwnerLease();
    this.disposal = Promise.all([guardedDisposal, ...proxyDisposals]).then(() => undefined);
    void this.disposal.catch(error => devLog("network-runtime", `service cleanup failed: ${formatError(error)}`));
  }

  /** Wait for owned native parents and listeners as well as synchronous subscriptions. */
  async disposeAsync(): Promise<void> {
    this.dispose();
    await this.disposal;
  }

  /** Reads persisted logical network state from VS Code global storage. */
  private loadState(): LogicalNetworkRegistryState | undefined {
    const sharedDocument = this.sharedNetworkStateStore.load();
    if (sharedDocument !== undefined) {
      this.sharedNetworkStateRevision = sharedDocument.revision;
      return sharedDocument.state;
    }

    const legacyState = this.context.globalState.get<LogicalNetworkRegistryState>(NETWORK_STATE_KEY);
    if (legacyState !== undefined) {
      const migratedDocument = this.sharedNetworkStateStore.save(legacyState);
      this.sharedNetworkStateRevision = migratedDocument.revision;
      return migratedDocument.state;
    }

    return undefined;
  }

  /** Persists durable logical network state. */
  private saveState(options: { readonly force?: boolean } = {}): void {
    if (this.applyingSharedNetworkState) {
      return;
    }

    const state = this.registry.getPersistedState();
    const signature = stringifyPersistedNetworkState(state);
    if (options.force !== true && signature === this.persistedNetworkStateSignature) {
      return;
    }

    const document = this.sharedNetworkStateStore.save(state);
    this.sharedNetworkStateRevision = document.revision;
    this.persistedNetworkStateSignature = signature;
    void this.context.globalState.update(NETWORK_STATE_KEY, state);
  }

  /** Persists registry-normalized state after legacy/shared files converge in memory. */
  private saveNormalizedPersistedStateIfChanged(): void {
    const normalizedSignature = stringifyPersistedNetworkState(this.registry.getPersistedState());
    if (normalizedSignature !== this.persistedNetworkStateSignature) {
      this.saveState({ force: true });
    }
  }

  /** Applies durable logical network state written by another VS Code window. */
  private async reloadSharedNetworkState(): Promise<void> {
    const document = this.sharedNetworkStateStore.load();
    if (document === undefined || document.revision === this.sharedNetworkStateRevision) {
      return;
    }

    const signature = stringifyPersistedNetworkState(document.state);
    if (signature === this.persistedNetworkStateSignature) {
      this.sharedNetworkStateRevision = document.revision;
      return;
    }

    const previousComposeAttachments = this.registry.getSnapshot().composeAttachments;
    this.applyingSharedNetworkState = true;
    try {
      this.registry.replacePersistedState(document.state);
      this.sharedNetworkStateRevision = document.revision;
      this.persistedNetworkStateSignature = signature;
    } finally {
      this.applyingSharedNetworkState = false;
    }
    this.saveNormalizedPersistedStateIfChanged();
    this.syncVscodeWindowProcessAttachment();

    if (this.ownsControlPlaneLease && tryAcquireControlPlaneOwnerLease()) {
      for (const networkId of changedComposeAttachmentNetworkIds(
        previousComposeAttachments, this.registry.getSnapshot().composeAttachments,
      )) {
        this.sharedNetworkComposeRefreshNetworkIds.add(networkId);
      }
      await this.refreshSharedNetworkRoutingState();
    } else if (this.ownsControlPlaneLease) {
      this.demoteControlPlaneOwner();
    }
  }

  /** Coalesces cross-window side effects without blocking adoption of a newer shared document. */
  private refreshSharedNetworkRoutingState(): Promise<void> {
    this.sharedNetworkRoutingRefreshQueued = true;
    if (this.sharedNetworkRoutingRefreshInFlight !== undefined) {
      return this.sharedNetworkRoutingRefreshInFlight;
    }
    // Reserve the slot before any registry side effect can synchronously re-enter this path.
    this.sharedNetworkRoutingRefreshInFlight = Promise.resolve()
      .then(() => this.refreshSharedNetworkRoutingStateSerially())
      .finally(() => {
        this.sharedNetworkRoutingRefreshInFlight = undefined;
        if (this.sharedNetworkRoutingRefreshQueued && this.ownsControlPlaneLease) {
          // A revision arriving at promise settlement still needs its trailing pass.
          void this.refreshSharedNetworkRoutingState().catch(() => undefined);
        }
      });
    return this.sharedNetworkRoutingRefreshInFlight;
  }

  /** Rebuilds Compose only for changed owners; other revisions keep routing files and DNS current without runtime reads. */
  private async refreshSharedNetworkRoutingStateSerially(): Promise<void> {
    do {
      this.sharedNetworkRoutingRefreshQueued = false;
      if (!this.ownsControlPlaneLease || !tryAcquireControlPlaneOwnerLease()) {
        this.sharedNetworkComposeRefreshNetworkIds.clear();
        this.demoteControlPlaneOwner();
        return;
      }
      const networkIds = [...this.sharedNetworkComposeRefreshNetworkIds];
      this.sharedNetworkComposeRefreshNetworkIds.clear();
      try {
        await this.reopenPersistedExposures();
        await this.writeHostAccessBindingsFile();
        if (!this.ownsControlPlaneLease) return;
        if (networkIds.length > 0) {
          const attachments = filterComposeAttachmentsByNetworkIds(this.registry.getSnapshot().composeAttachments, networkIds);
          await this.reconcileComposeOverrideFiles(attachments, { force: true });
          if (!this.ownsControlPlaneLease) return;
          await this.reconcileComposeAttachmentPublishedPorts({ force: true, networkIds }).catch(() => undefined);
        }
        if (!this.ownsControlPlaneLease) return;
        // Changed overrides were validated above. Publishing reuses them and still
        // repairs a missing file, instead of running the same Docker recovery twice.
        await this.writeComposeProjectRoutingFile();
        await this.writeTerminalNetworkSelectionFile();
        await this.rehydrateBrowserDnsAndProxies().catch(() => undefined);
        await this.syncLogicalPortRouters();
      } catch (error) {
        // Retain failed scopes for a later revision or background tick, without
        // turning a persistent filesystem failure into an immediate retry loop.
        if (this.ownsControlPlaneLease) {
          for (const networkId of networkIds) this.sharedNetworkComposeRefreshNetworkIds.add(networkId);
        }
        throw error;
      }
    } while (this.sharedNetworkRoutingRefreshQueued);
  }

  /** Reads the current VS Code workspace/window terminal default. */
  private loadVscodeWindowTerminalBinding(): VscodeWindowTerminalBinding | undefined {
    const binding = this.context.workspaceState.get<VscodeWindowTerminalBinding>(VSCODE_WINDOW_TERMINAL_BINDING_KEY);
    if (binding === undefined || this.registry.getNetwork(binding.networkId) === undefined) {
      return undefined;
    }

    return binding;
  }

  /** Persists the VS Code workspace/window terminal default separately from host-global network state. */
  private saveVscodeWindowTerminalBinding(): void {
    void this.context.workspaceState.update(VSCODE_WINDOW_TERMINAL_BINDING_KEY, this.vscodeWindowTerminalBinding);
  }

  /** Clears stale window defaults when their logical network is removed. */
  private reconcileVscodeWindowTerminalBinding(): void {
    if (
      this.vscodeWindowTerminalBinding === undefined ||
      this.registry.getNetwork(this.vscodeWindowTerminalBinding.networkId) !== undefined
    ) {
      return;
    }

    this.vscodeWindowTerminalBinding = undefined;
    this.saveVscodeWindowTerminalBinding();
    this.applyVscodeWindowTerminalEnvironment();
    this.syncVscodeWindowProcessAttachment();
    this.localChangeEvents.emit();
  }

  /** Updates VS Code's new-terminal environment for the current window/workspace. */
  private applyVscodeWindowTerminalEnvironment(): void {
    const binding = this.vscodeWindowTerminalBinding;
    const networkId = binding?.status === "attached" ? binding.networkId : undefined;
    if (process.platform === "darwin") {
      // Retire only the default-profile setting installed by PM. Native routing
      // below returns to normal host shells and their own runtime environment.
      this.guardedProfileUpdate = this.guardedProfileUpdate.catch(() => undefined)
        .then(() => this.restoreHostDefaultTerminalProfile());
      void this.guardedProfileUpdate.catch(error => devLog("network-runtime", `default profile update failed: ${formatError(error)}`));
    }

    applyTerminalHookEnvironment(
      this.context,
      networkId === undefined
        ? undefined
        : {
            networkId,
            networkName: this.registry.getNetwork(networkId)?.name,
            namespaceNetworks: this.registry.getSnapshot().networks,
            networkDnsAlias: normalizeBrowserDnsHostname(this.registry.getNetwork(networkId)?.name ?? ""),
            composeRoutingFilePath: this.getComposeProjectRoutingFilePath(networkId),
            terminalAttachmentMarkerDirectoryPath: this.getTerminalAttachmentMarkerDirectoryPath(),
            composeLogicalPorts: this.getComposeLogicalPortsForNetwork(networkId),
          },
    );
  }

  /** Store and restore only the profile value this window owns. */
  private async restoreHostDefaultTerminalProfile(): Promise<void> {
    if (vscode.workspace.workspaceFolders === undefined || vscode.workspace.workspaceFolders.length === 0) return;
    const configuration = vscode.workspace.getConfiguration("terminal.integrated");
    const profile = "Port Manager: Logical Network";
    const key = "portManager.previousTerminalProfile.osx.v1";
    const current = configuration.get<string>("defaultProfile.osx");
    const saved = this.context.workspaceState.get<{ value?: string }>(key);
    if (current === profile) await configuration.update("defaultProfile.osx", saved?.value, vscode.ConfigurationTarget.Workspace);
    if (saved !== undefined) await this.context.workspaceState.update(key, undefined);
  }

  /**
   * Prepares the loopback host before VS Code starts inheriting native-hook
   * variables. Env collection alone cannot run ifconfig, so persisted window
   * defaults fail closed instead of falling back to localhost high ports.
   */
  private async refreshVscodeWindowTerminalEnvironment(options: { readonly interactive: boolean }): Promise<void> {
    const binding = this.vscodeWindowTerminalBinding;
    const settings = readPortManagerSettings();

    if (binding !== undefined) {
      let nextBinding = binding;

      if (settings.enabled && shouldInjectTerminalHook(settings)) {
        try {
          await ensureLoopbackAddressRoutingHostReady(
            loopbackAddressForNetwork(binding.networkId),
            resolveTerminalLoopbackAddressRoutingMode(settings),
          );
          if (binding.status === "error") {
            nextBinding = { ...binding, status: "attached", errorMessage: undefined };
          }
        } catch (error) {
          nextBinding = { ...binding, status: "error", errorMessage: formatError(error) };
        }
      }

      if (nextBinding !== binding) {
        this.vscodeWindowTerminalBinding = nextBinding;
        this.saveVscodeWindowTerminalBinding();
        this.localChangeEvents.emit();
      }
    } else if (shouldUseGlobalNetworkTerminalEnvironment(settings)) {
      // No persisted window binding means new terminals inherit the reserved
      // global network. Prepare its fixed loopback alias opportunistically, but
      // do not fall back to a plain localhost identity on setup failure.
      await ensureLoopbackAddressRoutingHostReady(
        loopbackAddressForNetwork(GLOBAL_LOGICAL_NETWORK_ID),
        resolveTerminalLoopbackAddressRoutingMode(settings),
      ).catch(() => undefined);
    }

    this.applyVscodeWindowTerminalEnvironment();
    this.syncVscodeWindowProcessAttachment();
  }

  /** Sends the current network routing script to all already-open VS Code terminals. */
  private async injectRoutingIntoOpenVscodeTerminals(
    network: LogicalNetwork,
    settings: PortManagerSettings,
  ): Promise<number> {
    const injectedTerminalCount = sendCommandToOpenVscodeTerminals(
      this.buildTerminalRoutingScript(network, settings),
    );
    await this.refreshTerminals().catch(() => []);
    return injectedTerminalCount;
  }

  /** Labels a newly opened VS Code terminal after env collection selects a network. */
  private scheduleVscodeTerminalTitleRefresh(terminal: vscode.Terminal): void {
    const networkId = this.vscodeWindowTerminalBinding?.networkId;
    const network = networkId === undefined ? undefined : this.registry.getNetwork(networkId);

    if (network === undefined) {
      return;
    }

    setTimeout(() => {
      try {
        terminal.sendText(buildTerminalTitleShell(buildPortManagerTerminalTitle(network.name)), true);
      } catch {
        // The terminal can close between the open event and the delayed title write.
      }
    }, 250);
  }

  /** Sends a delayed title command to a known terminal window after shell state changes. */
  private scheduleTerminalWindowTitleRefresh(
    terminalWindow: TerminalWindow,
    networkName: string,
    processRows: readonly ProcessTableRow[],
  ): void {
    setTimeout(() => {
      void sendCommandToTerminalWindow(
        terminalWindow,
        buildTerminalTitleShell(buildPortManagerTerminalTitle(networkName)),
        processRows,
        this.getTtyInputHelperPath(),
      ).catch(() => undefined);
    }, 250);
  }

  /** Reads process rows used only to match VS Code Terminal objects to OS-discovered TTY rows. */
  private async listProcessRowsForTerminalControl(): Promise<readonly ProcessTableRow[]> {
    return this.processTableProvider.list().catch(() => []);
  }

  /** Packaged helper used to inject commands into generic PTY-backed terminal sessions. */
  private getTtyInputHelperPath(): string {
    return this.context.asAbsolutePath(getTtyInputHelperRelativePath());
  }

  /** Reads saved binding presets from VS Code global state. */
  private loadBindingPresets(): readonly BindingPreset[] {
    return this.context.globalState.get<readonly BindingPreset[]>(BINDING_PRESETS_KEY) ?? [];
  }

  /** Persists saved binding presets in VS Code global state. */
  private saveBindingPresets(presets: readonly BindingPreset[]): void {
    void this.context.globalState.update(BINDING_PRESETS_KEY, presets);
  }

  /** True when applying a preset would recreate the same host access row. */
  private hasEquivalentHostAccessBinding(networkId: string, preset: BindingPresetHostAccess): boolean {
    return this.registry
      .getSnapshot()
      .hostAccessBindings.some(
        (binding) =>
          binding.networkId === networkId &&
          binding.protocol === "tcp" &&
          binding.logicalPort === preset.logicalPort &&
          binding.hostAddress === preset.hostAddress &&
          binding.hostPort === preset.hostPort,
      );
  }

  /** True when applying a preset would recreate the same host exposure row. */
  private hasEquivalentHostExposure(networkId: string, preset: BindingPresetExposure): boolean {
    return this.registry
      .getSnapshot()
      .exposures.some(
        (exposure) =>
          exposure.networkId === networkId &&
          exposure.protocol === "tcp" &&
          exposure.hostAddress === preset.hostAddress &&
          exposure.hostPort === preset.hostPort &&
          exposure.targetAddress === preset.targetAddress &&
          exposure.targetPort === preset.targetPort,
      );
  }

  /**
   * Restores active proxy listeners after extension reload. If a host port is
   * now occupied, the exposure remains visible with an error status.
   */
  private async reopenPersistedExposures(): Promise<void> {
    for (const exposure of this.registry.getSnapshot().exposures) {
      if (exposure.status !== "active") {
        continue;
      }

      try {
        await this.openHostExposureListener(exposure);
      } catch (error) {
        this.registry.updateExposure({
          ...exposure,
          status: "error",
          errorMessage: formatError(error),
        });
      }
    }
  }

  /**
   * Repairs clone attachments that were accidentally registered from the clone.
   *
   * When a Port Manager-generated compose project is attached as-is, Docker's
   * hidden host port can be persisted as the logical port. The discovery adapter
   * can recover the original host port from stopped original containers, then
   * the normal compose route restore path re-registers the daemon rows.
   */
  private async repairPersistedPortManagerCloneComposeAttachments(): Promise<void> {
    const attachments = this.registry
      .getSnapshot()
      .composeAttachments.filter(
        (attachment) => isRestorableComposeAttachment(attachment) && attachment.mutation === undefined,
      );

    if (attachments.length === 0) {
      return;
    }

    const settings = readContainerRuntimeSettings();
    for (const attachment of attachments.filter(isRestorableComposeAttachment)) {
      const recoveredPorts = await this.containerServiceDiscovery
        .recoverPortManagerClonePorts(settings, attachment.composeFiles, attachment.ports)
        .catch(() => attachment.ports);

      if (!composePortsChanged(attachment.ports, recoveredPorts)) {
        continue;
      }

      if (this.processService !== undefined && !usesLoopbackAddressOnlyRouting(readPortManagerSettings())) {
        await this.processService.start().catch(() => undefined);
        await Promise.all(
          attachment.ports
            .map((port) => port.processId)
            .filter((processId): processId is string => processId !== undefined)
            .map((processId) => this.processService!.removeProcess(processId).catch(() => undefined)),
        );
      }

      this.registry.updateComposeAttachment({
        ...attachment,
        ports: recoveredPorts.map(dropComposeProcessId),
      });
    }
  }

  /**
   * Starts a low-frequency poll for external signals that VS Code may miss.
   *
   * File watchers and terminal events are best effort, and Docker can recreate
   * hidden containers without an extension event. This loop reconciles terminal
   * markers, container candidates, generated routing files, and then lets
   * registry events refresh the UI only when the observed state changed.
   *
   * The cadence is adaptive: quiet ticks stretch the interval toward a cap so
   * an idle workspace stops burning process scans, and any activity signal
   * snaps back to the fast interval.
   */
  private startRoutingSignalRefreshLoop(): void {
    if (this.routingSignalRefreshTimer !== undefined) {
      return;
    }

    this.routingSignalRefreshDelayMs = ROUTING_SIGNAL_REFRESH_INTERVAL_MS;
    this.scheduleNextRoutingSignalRefresh();
  }

  private scheduleNextRoutingSignalRefresh(): void {
    if (!this.ownsControlPlaneLease || this.routingSignalRefreshTimer !== undefined) {
      return;
    }

    this.routingSignalRefreshTimer = setTimeout(() => {
      this.routingSignalRefreshTimer = undefined;
      void this.refreshRoutingSignals().finally(() => {
        this.updateRoutingSignalRefreshDelay();
        this.scheduleNextRoutingSignalRefresh();
      });
    }, this.routingSignalRefreshDelayMs);
    this.routingSignalRefreshTimer.unref?.();
  }

  /**
   * Doubles the idle interval after quiet ticks and resets it after activity.
   * "Quiet" means no activity signal arrived and the cheap state fingerprint
   * did not move since the previous tick.
   */
  private updateRoutingSignalRefreshDelay(): void {
    const nextSignature = this.buildRoutingActivitySignature();
    const changed = this.routingSignalActivityObserved || nextSignature !== this.routingSignalActivitySignature;
    this.routingSignalActivityObserved = false;
    this.routingSignalActivitySignature = nextSignature;

    if (changed) {
      this.routingSignalRefreshDelayMs = ROUTING_SIGNAL_REFRESH_INTERVAL_MS;
      return;
    }

    this.routingSignalRefreshDelayMs = Math.min(
      this.routingSignalRefreshDelayMs * 2,
      this.maxRoutingSignalRefreshDelayMs(),
    );
  }

  /**
   * Compose attachments rely on container lifecycle events for fast reaction.
   * Without a healthy event stream, polling is the only external-change
   * detector, so idle backoff stays tighter while compose routing is live.
   */
  private maxRoutingSignalRefreshDelayMs(): number {
    const composeAttached = this.registry
      .getSnapshot()
      .composeAttachments.some(isRestorableComposeAttachment);

    if (composeAttached && this.containerEventsWatcher?.isHealthy() !== true) {
      return ROUTING_SIGNAL_REFRESH_DEGRADED_MAX_INTERVAL_MS;
    }

    return ROUTING_SIGNAL_REFRESH_MAX_INTERVAL_MS;
  }

  /** Cheap fingerprint of routing-relevant state; scans and spawns stay out of this path. */
  private buildRoutingActivitySignature(): string {
    const snapshot = this.registry.getSnapshot();
    const agentSnapshot = this.processService?.getSnapshot();

    return [
      snapshot.networks.length,
      snapshot.attachments.length,
      snapshot.composeAttachments.length,
      snapshot.exposures.length,
      snapshot.hostAccessBindings.length,
      snapshot.terminalWindows.length,
      snapshot.containerServiceCandidates.length,
      agentSnapshot?.routes.length ?? 0,
      agentSnapshot?.processes.length ?? 0,
      this.terminalAttachmentMarkerSignature,
      vscode.window.terminals.length,
    ].join("|");
  }

  /**
   * Snaps the background loop back to its fast cadence. Called from paths that
   * indicate routing state is moving: user commands, registry mutations,
   * terminal lifecycle events, marker changes, and container events.
   */
  private notifyRoutingActivity(options: { readonly refreshNow?: boolean } = {}): void {
    this.routingSignalActivityObserved = true;
    const wasIdle = this.routingSignalRefreshDelayMs > ROUTING_SIGNAL_REFRESH_INTERVAL_MS;
    this.routingSignalRefreshDelayMs = ROUTING_SIGNAL_REFRESH_INTERVAL_MS;

    if (!this.ownsControlPlaneLease) {
      return;
    }

    // Re-arm a long pending idle timer so the fast cadence applies immediately.
    // Fast-cadence timers are left alone: constant activity must not keep
    // pushing the reconcile-of-last-resort further into the future.
    if (wasIdle && this.routingSignalRefreshTimer !== undefined) {
      clearTimeout(this.routingSignalRefreshTimer);
      this.routingSignalRefreshTimer = undefined;
    }
    this.scheduleNextRoutingSignalRefresh();

    if (options.refreshNow === true) {
      void this.refreshRoutingSignals();
    }
  }

  /** Performs one serialized background refresh of terminals and container-backed routes. */
  private async refreshRoutingSignals(): Promise<void> {
    if (this.routingSignalRefreshInFlight !== undefined) {
      return this.routingSignalRefreshInFlight;
    }

    this.routingSignalRefreshInFlight = this.refreshRoutingSignalsExclusive().finally(() => {
      this.routingSignalRefreshInFlight = undefined;
    });

    return this.routingSignalRefreshInFlight;
  }

  private async refreshRoutingSignalsExclusive(): Promise<void> {
    if (!this.ownsControlPlaneLease || !tryAcquireControlPlaneOwnerLease()) {
      this.demoteControlPlaneOwner();
      return;
    }

    this.syncComposeRoutingFreshnessHeartbeat();
    this.syncContainerEventsWatcher();
    if (this.sharedNetworkComposeRefreshNetworkIds.size > 0) {
      await this.refreshSharedNetworkRoutingState().catch(() => undefined);
    }
    await Promise.all([
      this.refreshTerminals({ background: true }).catch(() => []),
      this.refreshBackgroundContainerState().catch(() => undefined),
    ]);
    /*
     * Keep the live runtime fallback for Docker events that were missed, but
     * do not force generated override recovery here. The convergence step
     * below republishes routing files and recreates an override only when its
     * generated file is actually missing.
     */
    await this.convergeDaemonAndRoutingState();
    await Promise.all([
      this.syncLogicalPortRouters().catch(() => undefined),
      this.syncBrowserNetworkProxies().catch(() => undefined),
    ]);
    await this.writeTerminalNetworkSelectionFile().catch(() => undefined);
  }

  /**
   * Native docker shims fail closed when a scoped compose TSV mtime exceeds the
   * route-table TTL, so live compose attachments need touches on a cadence the
   * adaptive reconcile loop no longer guarantees. Touching is a handful of
   * utimes calls; the heavy reconcile work stays on the adaptive loop.
   */
  private syncComposeRoutingFreshnessHeartbeat(): void {
    const composeAttached = this.registry
      .getSnapshot()
      .composeAttachments.some(isRestorableComposeAttachment);

    if (!composeAttached || !this.ownsControlPlaneLease) {
      this.stopComposeRoutingFreshnessHeartbeat();
      return;
    }

    if (this.composeRoutingFreshnessTimer !== undefined) {
      return;
    }

    this.composeRoutingFreshnessTimer = setInterval(() => {
      void this.touchComposeRoutingFreshnessPaths();
    }, COMPOSE_ROUTING_FRESHNESS_INTERVAL_MS);
    this.composeRoutingFreshnessTimer.unref?.();
  }

  private stopComposeRoutingFreshnessHeartbeat(): void {
    if (this.composeRoutingFreshnessTimer !== undefined) {
      clearInterval(this.composeRoutingFreshnessTimer);
      this.composeRoutingFreshnessTimer = undefined;
    }
  }

  private async touchComposeRoutingFreshnessPaths(): Promise<void> {
    const refreshedAt = new Date();
    await Promise.all(
      this.composeRoutingFreshnessPaths.map((filePath) =>
        fs.utimes(filePath, refreshedAt, refreshedAt).catch(() => undefined),
      ),
    );
  }

  /**
   * Keeps a container lifecycle event stream open while compose attachments or
   * container-backed networks exist. Events replace fast polling: the stream is
   * silent when Docker is quiet and wakes the reconcile loop immediately when a
   * container starts, stops, or is recreated.
   */
  private syncContainerEventsWatcher(): void {
    const snapshot = this.registry.getSnapshot();
    const containerFeaturesActive = this.sidebarVisible ||
      snapshot.composeAttachments.some(isRestorableComposeAttachment) ||
      snapshot.networks.some((network) => network.runtimeKind === "container");

    if (!containerFeaturesActive || !this.ownsControlPlaneLease || !readContainerEventsWatchEnabled()) {
      this.stopContainerEventsWatcher();
      return;
    }

    if (this.containerEventsWatcher !== undefined) {
      return;
    }

    this.containerEventsWatcher = new ContainerEventsWatcher({
      readSettings: () => readContainerRuntimeSettings(),
      onEvent: (changes) => this.handleContainerRuntimeEvent(changes),
    });
    this.containerEventsWatcher.start();
  }

  private stopContainerEventsWatcher(): void {
    this.containerEventsWatcher?.dispose();
    this.containerEventsWatcher = undefined;
  }

  /**
   * Reacts to a container lifecycle event with a targeted converge. This is a
   * foreground-style pass: background gates (shared refresh stamp, interval
   * throttles) must not delay reconciliation the event already justified.
   */
  private async handleContainerRuntimeEvent(changes: readonly ContainerRuntimeChange[]): Promise<void> {
    if (!this.ownsControlPlaneLease) {
      return;
    }

    // Wait out an older poll before taking the event's snapshot. Joining a
    // read that started before the event could otherwise hide its final port.
    await this.sharedNetworkRoutingRefreshInFlight?.catch(() => undefined);
    await this.backgroundContainerRefreshInFlight?.catch(() => undefined);
    await this.containerServiceRefreshInFlight?.catch(() => undefined);
    await this.composeAttachmentReconcileInFlight?.catch(() => undefined);
    if (!this.ownsControlPlaneLease) {
      return;
    }
    const snapshot = this.registry.getSnapshot();
    const networkIds = containerRuntimeChangeNetworkIds(changes, snapshot.composeAttachments, readContainerRuntimeSettings());
    const hasNamespaceHolders = snapshot.networks.some((network) => network.runtimeKind === "container");
    if (networkIds.length === 0 && !this.sidebarVisible && !hasNamespaceHolders) {
      return;
    }
    this.notifyRoutingActivity();
    const options: BackgroundRefreshOptions = { force: true, networkIds, discoverySessions: new Map() };
    await this.refreshContainerServices(options).catch(() => []);
    if (networkIds.length > 0 && this.ownsControlPlaneLease) {
      await this.reconcileComposeAttachmentPublishedPorts(options).catch(() => undefined);
      await this.writeComposeProjectRoutingFile({ forceComposeOverrideRefresh: true, networkIds }).catch(() => undefined);
    }
  }

  /**
   * Closes the small stale window after a compose attach/copy command.
   *
   * Registry change events also rewrite these files, but they are intentionally
   * fire-and-forget. Waiting here means a terminal that was already attached to
   * the target network can run `docker compose` immediately after the command
   * returns and see the new project routing rows.
   */
  private async convergeAfterComposeAttachmentChange(attachments: readonly ComposeAttachment[]): Promise<void> {
    if (attachments.length === 0) {
      return;
    }

    await this.reconcileComposeOverrideFiles(attachments, { force: true }).catch(() => undefined);
    await this.reconcileComposeAttachmentPublishedPorts({ force: true }).catch(() => undefined);
    await this.writeComposeProjectRoutingFile({ forceComposeOverrideRefresh: true }).catch(() => undefined);
    await this.writeTerminalNetworkSelectionFile().catch(() => undefined);
    await this.ensureDaemonRouteTablesMaterialized({
      force: true,
      networkIds: attachments.map((attachment) => attachment.networkId),
    }).catch(() => undefined);
    await this.convergeDaemonAndRoutingState();
    await this.refreshVscodeWindowTerminalEnvironment({ interactive: false }).catch(() => undefined);
    await this.reapplyRoutingToAttachedTerminalWindows().catch(() => 0);
    await this.refreshContainerServices().catch(() => []);
    await this.syncBrowserNetworkProxies({ allowAdministratorPrompt: true }).catch(() => undefined);
    this.localChangeEvents.emit();
  }

  /**
   * Rebuilds generated state after a compose attachment has already been
   * removed from the registry. The removed attachment only contributes its
   * network id; every file and daemon row is regenerated from the current
   * registry snapshot so stale yaml/routing entries cannot survive detach.
   */
  private async convergeAfterComposeAttachmentRemoval(networkIds: readonly string[]): Promise<void> {
    const uniqueNetworkIds = [...new Set(networkIds)];

    await this.reconcileComposeAttachmentPublishedPorts({ force: true }).catch(() => undefined);
    await this.writeComposeProjectRoutingFile({ forceComposeOverrideRefresh: true }).catch(() => undefined);
    await this.writeTerminalNetworkSelectionFile().catch(() => undefined);
    await this.ensureDaemonRouteTablesMaterialized({ force: true, networkIds: uniqueNetworkIds }).catch(
      () => undefined,
    );
    await this.convergeDaemonAndRoutingState();
    await this.refreshVscodeWindowTerminalEnvironment({ interactive: false }).catch(() => undefined);
    await this.reapplyRoutingToAttachedTerminalWindows().catch(() => 0);
    await this.refreshContainerServices().catch(() => []);
    await this.syncBrowserNetworkProxies({ allowAdministratorPrompt: true }).catch(() => undefined);
    this.localChangeEvents.emit();
  }

  /** Ensures an attached hidden Compose project has its generated override before wrappers can route to it. */
  private async restoreComposeAttachmentOverrideBeforeRouting(
    attachment: ComposeAttachment,
    options: ComposeOverrideReconcileOptions = {},
  ): Promise<void> {
    await this.reconcileComposeOverrideFiles([attachment], options);
  }

  /** Applies the same loopback model to regenerated Compose overrides as new attaches use. */
  private shouldPreserveComposeHiddenPublishedHostPorts(): boolean {
    return resolveTerminalLoopbackAddressRoutingMode(readPortManagerSettings()) !== "high-port";
  }

  /** Ensures persisted clone host-publish addresses exist before Docker tries to bind them. */
  private async ensureComposeHiddenPublishHostsReady(state: ComposePortMutationState): Promise<void> {
    const addresses = [
      ...new Set(
        state.hiddenPorts
          .map((port) => port.actualHostAddress.trim())
          .filter(isNonDefaultLoopbackIpv4Address),
      ),
    ];
    if (addresses.length === 0) {
      return;
    }

    const mode = resolveTerminalLoopbackAddressRoutingMode(readPortManagerSettings());
    for (const address of addresses) {
      try {
        await ensureLoopbackAddressRoutingHostReady(address, mode);
      } catch (error) {
        throw new Error(`Cannot prepare Docker Compose hidden loopback host ${address}.`, {
          cause: error,
        });
      }
    }
  }

  /** Rebuilds generated Compose files/routes before a terminal receives routing env. */
  private async ensureNetworkComposeRoutingArtifacts(networkId: string): Promise<void> {
    const attachments = this.registry
      .getSnapshot()
      .composeAttachments.filter((attachment) => attachment.networkId === networkId && isRestorableComposeAttachment(attachment));

    if (attachments.length > 0) {
      await this.reconcileComposeOverrideFiles(attachments, { force: true });
      await this.reconcileComposeAttachmentPublishedPorts({ force: true }).catch(() => undefined);
    }

    await this.writeComposeProjectRoutingFile({ forceComposeOverrideRefresh: attachments.length > 0 }).catch(
      () => undefined,
    );
    await this.writeTerminalNetworkSelectionFile().catch(() => undefined);
    await this.ensureDaemonRouteTablesMaterialized({ force: true, networkIds: [networkId] }).catch(() => undefined);
  }

  /**
   * Gradually converges all generated routing channels after missed events.
   *
   * UI state is durable in VS Code storage, while the daemon and generated files
   * are disposable runtime state. Running this from the background refresh loop
   * makes stale daemon replacement, host-access files, compose project maps,
   * daemon route tables, and localhost logical routers eventually agree even
   * when VS Code or Docker drops an event.
   */
  private async convergeDaemonAndRoutingState(): Promise<boolean> {
    if (this.daemonConvergenceInFlight !== undefined) {
      return this.daemonConvergenceInFlight;
    }

    this.daemonConvergenceInFlight = this.convergeDaemonAndRoutingStateExclusive().finally(() => {
      this.daemonConvergenceInFlight = undefined;
    });

    return this.daemonConvergenceInFlight;
  }

  private async convergeDaemonAndRoutingStateExclusive(): Promise<boolean> {
    this.ensureSharedNetworkStateFileMaterialized();
    const daemonConvergence = await this.ensureCurrentProcessDaemon().catch(() => daemonNotReady());
    return continueWhenDaemonLifecycleReady(daemonConvergence, async () => {
      await this.writeHostAccessBindingsFile().catch(() => undefined);
      await this.writeComposeProjectRoutingFile().catch(() => undefined);
      await this.writeTerminalNetworkSelectionFile().catch(() => undefined);
      await this.ensureComposeRouteProcessesForAttachments(
        this.registry.getSnapshot().composeAttachments.filter(isRestorableComposeAttachment),
      ).catch(() => undefined);

      /*
       * The agent owns periodic OS listener polling. Background convergence should
       * not force an additional full listener scan every minute. The only
       * exception is a missing route-table file, which means generated storage was
       * cleaned and the daemon must write its current snapshot back to disk.
       */
      await this.ensureDaemonRouteTablesMaterialized().catch(() => undefined);
      await this.rehydrateBrowserDnsAndProxies().catch(() => undefined);
      await this.syncLogicalPortRouters().catch(() => undefined);
    });
  }

  /**
   * Ensures the singleton daemon is connected and belongs to this extension
   * build. Restart failures are backed off because route convergence continues
   * through file regeneration and compose rehydration on later passes.
   */
  /**
   * True when this window should run the daemon so the logical port gateway can
   * discover live logical ports (via the listener scan) and relocate
   * non-network servers, even in loopback-address-only mode where routing would
   * otherwise need no daemon. Gated by the gateway setting and native support.
   */
  private shouldRunLogicalPortGatewayDaemon(settings: PortManagerSettings = readPortManagerSettings()): boolean {
    return settings.logicalPortGateway && shouldInjectTerminalHook(settings);
  }

  private async ensureCurrentProcessDaemon(
    options: { readonly refreshAfterRestart?: boolean } = {},
  ): Promise<DaemonLifecycleConvergenceResult> {
    if (this.processService === undefined) {
      return daemonReadyWithoutTransition();
    }
    if (this.processService.isAutomaticStartSuspended?.()) return daemonNotReady();
    const settings = readPortManagerSettings();
    if (usesLoopbackAddressOnlyRouting(settings) && !this.shouldRunLogicalPortGatewayDaemon(settings)) {
      return daemonReadyWithoutTransition();
    }

    const restartBackoff = { untilMs: this.daemonRestartBackoffUntilMs };
    try {
      const result = await convergeDaemonLifecycle(createDaemonLifecyclePort(this.processService), {
        restartBackoff,
        restartBackoffMs: DAEMON_RESTART_BACKOFF_MS,
        // Rehydration immediately forces its own repair after this method, so
        // retain its deferred path and avoid two full listener scans.
        repairRoutingAfterTransition: options.refreshAfterRestart !== false,
      });
      const identity = daemonIncarnationKey(this.processService.getSnapshot().daemon);
      if (identity !== this.recoveredDaemonIdentity) this.initialDaemonRoutingRecoveryPending = true;
      if (result.ready && options.refreshAfterRestart !== false && this.initialDaemonRoutingRecoveryPending) {
        // A surviving daemon's metadata can arrive before its initial route
        // snapshot. Empty routes (or existing files) cannot prove that listeners
        // were rediscovered after the extension was absent. Transition repair
        // already provides this guarantee; otherwise request it once here.
        if (!result.transitioned) {
          await this.processService.repairRoutingState();
        }
        if (identity === undefined || identity !== daemonIncarnationKey(this.processService.getSnapshot().daemon) ||
            this.processService.isAutomaticStartSuspended?.()) return daemonNotReady();
        // Keep recovery pending when scanning/publication throws so the next
        // automatic convergence retries without requiring a manual Fix command.
        this.initialDaemonRoutingRecoveryPending = false;
        this.recoveredDaemonIdentity = identity;
      }
      if (result.transitioned) {
        this.localChangeEvents.emit();
      }
      return result;
    } finally {
      // A rejected replacement leaves the gate in place; successful restarts
      // clear it inside the lifecycle helper.
      this.daemonRestartBackoffUntilMs = restartBackoff.untilMs;
    }
  }

  /** Incomplete snapshots may add listeners, but cannot prove old ones disappeared. */
  private hasAuthoritativeDaemonRoutingState(): boolean {
    if (this.processService === undefined) return true;
    const settings = readPortManagerSettings();
    if (usesLoopbackAddressOnlyRouting(settings) && !this.shouldRunLogicalPortGatewayDaemon(settings)) return true;
    return !this.processService.isAutomaticStartSuspended?.() && !this.initialDaemonRoutingRecoveryPending &&
      this.recoveredDaemonIdentity !== undefined &&
      this.recoveredDaemonIdentity === daemonIncarnationKey(this.processService.getSnapshot().daemon);
  }

  /** Recreates the shared durable state document when globalStorage was cleaned under a live extension host. */
  private ensureSharedNetworkStateFileMaterialized(): void {
    try {
      if (syncFs.existsSync(this.sharedNetworkStateStore.filePath)) {
        return;
      }
    } catch {
      // If stat itself fails, saving the current in-memory registry is the safer recovery path.
    }

    this.saveState({ force: true });
  }

  /**
   * Forces the daemon to rewrite sharded route-table JSON after cleanup, while
   * keeping normal background convergence cheap when generated network files exist.
   */
  private async ensureDaemonRouteTablesMaterialized(
    options: { readonly force?: boolean; readonly networkIds?: readonly string[] } = {},
  ): Promise<void> {
    if (this.processService === undefined) {
      return;
    }
    const settings = readPortManagerSettings();
    if (usesLoopbackAddressOnlyRouting(settings) && !this.shouldRunLogicalPortGatewayDaemon(settings)) {
      return;
    }

    if (options.force !== true) {
      /*
       * A network without an active route intentionally has no scoped JSON.
       * Treating every durable network as a required file made normal
       * convergence launch a fresh listener scan forever in idle workspaces.
       */
      const targetNetworkIds =
        options.networkIds ??
        [
          ...new Set(
            this.processService
              .getSnapshot()
              .routes.map((route) => route.networkId)
              .filter((networkId): networkId is string => networkId !== undefined && networkId.length > 0),
          ),
        ];
      const routeTablePaths = [
        ...new Set(targetNetworkIds.map((networkId) => getRouteTablePathForNetwork(networkId))),
      ];
      if (routeTablePaths.length === 0) {
        return;
      }

      const routeTableTtlMs = readPortManagerSettings().routeTableTtlSeconds * 1000;
      if (
        (await Promise.all(routeTablePaths.map((routeTablePath) => routeTableFileIsFresh(routeTablePath, routeTableTtlMs)))).every(Boolean)
      ) {
        return;
      }
    }

    await this.processService.start();
    const identity = daemonIncarnationKey(this.processService.getSnapshot().daemon);
    // Ordinary refreshes may reuse a listener cache and native route writes are
    // normally coalesced. Missing/cleaned files require the stronger contract:
    // one fresh listener scan plus completed publication before returning.
    await this.processService.repairRoutingState();
    if (identity === undefined || identity !== daemonIncarnationKey(this.processService.getSnapshot().daemon) ||
        this.processService.isAutomaticStartSuspended?.()) throw new Error("Daemon changed during route recovery; retrying is required.");
    // Explicit rehydration can satisfy the same startup requirement while
    // retaining its deferred scan order and avoiding a later duplicate scan.
    this.initialDaemonRoutingRecoveryPending = false;
    this.recoveredDaemonIdentity = identity;
  }

  /**
   * Re-sources routing only during explicit attachment mutations.
   *
   * Generated-file repair deliberately does not call this method: a surviving
   * terminal may currently have Vite, Django, a REPL, or another foreground
   * process reading stdin, so injecting shell syntax would corrupt that task.
   */
  private async reapplyRoutingToAttachedTerminalWindows(): Promise<number> {
    const settings = readPortManagerSettings();
    if (!settings.enabled || !shouldInjectTerminalHook(settings)) {
      return 0;
    }

    const snapshot = this.registry.getSnapshot();
    const attachmentByTerminalWindowId = new Map(
      snapshot.attachments
        .filter(
          (attachment): attachment is TerminalAttachment & { readonly terminalWindowId: string } =>
            attachment.status === "attached" && attachment.terminalWindowId !== undefined,
        )
        .map((attachment) => [attachment.terminalWindowId, attachment]),
    );
    const windowBinding = this.vscodeWindowTerminalBinding;
    const boundNetwork =
      windowBinding?.status === "attached" ? this.registry.getNetwork(windowBinding.networkId) : undefined;
    const targetNetworkByTerminalWindowId = new Map<string, string>();

    /*
     * Window environment collections affect only terminals created after the
     * extension host reload. For existing terminals, a per-terminal attachment
     * takes precedence over the window default; applying the default blindly
     * would move explicitly isolated terminals into the wrong network.
     */
    for (const terminalWindow of snapshot.terminalWindows) {
      const attachment = attachmentByTerminalWindowId.get(terminalWindow.id);
      if (attachment !== undefined) {
        const network = this.registry.getNetwork(attachment.networkId);
        if (network?.runtimeKind === "nativeHelper") {
          targetNetworkByTerminalWindowId.set(terminalWindow.id, network.id);
        }
        // A container or otherwise non-native explicit attachment must also
        // block the VS Code window default from overwriting that terminal.
        continue;
      }
      if (terminalWindow.source === "vscode" && boundNetwork?.runtimeKind === "nativeHelper") {
        targetNetworkByTerminalWindowId.set(terminalWindow.id, boundNetwork.id);
      }
    }

    // Terminal matching needs the process table, but every injection in this
    // repair generation can share the same immutable observation.
    const processRows =
      targetNetworkByTerminalWindowId.size === 0 ? [] : await this.listProcessRowsForTerminalControl();
    let injectedCount = 0;
    for (const [terminalWindowId, networkId] of targetNetworkByTerminalWindowId) {
      const result = await this.injectRoutingIntoTerminalWindow(
        terminalWindowId,
        networkId,
        settings,
        processRows,
      ).catch(() => undefined);
      if (result?.injected === true) {
        injectedCount++;
      }
    }

    return injectedCount;
  }

  /**
   * Watches the marker directory with Node's native watcher in addition to the
   * VS Code watcher. Global storage file events can lag or be dropped outside a
   * workspace folder, while this watcher observes the exact directory the shell
   * writes to.
   */
  private watchTerminalAttachmentMarkers(directoryPath: string): DisposableLike {
    try {
      const watcher = syncFs.watch(directoryPath, { persistent: false }, (_eventType, fileName) => {
        const markerName = fileName === undefined || fileName === null ? undefined : path.basename(String(fileName));
        if (markerName === undefined) {
          this.scheduleTerminalAttachmentRefreshBurst();
        } else if (markerName.endsWith(".tsv")) {
          void this.scheduleTerminalAttachmentRefreshBurstForMarkerName(markerName);
        }
      });
      watcher.on("error", () => undefined);
      return {
        dispose: () => watcher.close(),
      };
    } catch {
      return {
        dispose: () => undefined,
      };
    }
  }

  /**
   * Watches cross-window owner lease files so surviving windows can take over
   * immediately when the current owner releases its lease during shutdown.
   */
  private watchOwnerLeaseFiles(): DisposableLike {
    const watchedFilesByDirectory = new Map<string, Set<string>>();
    for (const ownerPath of [LOGICAL_ROUTER_OWNER_PATH, BROWSER_NETWORK_PROXY_OWNER_PATH, CONTROL_PLANE_OWNER_PATH]) {
      const directoryPath = path.dirname(ownerPath);
      const fileName = path.basename(ownerPath);
      const fileNames = watchedFilesByDirectory.get(directoryPath) ?? new Set<string>();
      fileNames.add(fileName);
      watchedFilesByDirectory.set(directoryPath, fileNames);
    }

    const watchers: syncFs.FSWatcher[] = [];
    for (const [directoryPath, watchedFileNames] of watchedFilesByDirectory.entries()) {
      try {
        syncFs.mkdirSync(directoryPath, { recursive: true });
        const watcher = syncFs.watch(directoryPath, { persistent: false }, (_eventType, fileName) => {
          const changedName = fileName === undefined || fileName === null ? undefined : path.basename(String(fileName));
          if (changedName !== undefined && !watchedFileNames.has(changedName)) {
            return;
          }

          this.refreshOwnerLeaseFromFileSignal(changedName);
        });
        watcher.on("error", () => undefined);
        watchers.push(watcher);
      } catch {
        // The background refresh loop still repairs stale ownership if file watching is unavailable.
      }
    }

    return {
      dispose: () => {
        for (const watcher of watchers) {
          watcher.close();
        }
      },
    };
  }

  /** Attempts ownership handoff for lease files touched by another extension host. */
  private refreshOwnerLeaseFromFileSignal(changedName: string | undefined): void {
    const controlPlaneChanged = changedName === undefined || changedName === path.basename(CONTROL_PLANE_OWNER_PATH);
    const logicalRouterChanged =
      changedName === undefined || changedName === path.basename(LOGICAL_ROUTER_OWNER_PATH);
    const browserNetworkProxyChanged =
      changedName === undefined || changedName === path.basename(BROWSER_NETWORK_PROXY_OWNER_PATH);
    if (controlPlaneChanged) {
      invalidateControlPlaneOwnerDisplayCache();
    }

    /*
     * Another window may take control-plane ownership on demand (the "make this
     * window owner" action steals the lease). When this window still owns the
     * lease but the file now names a different, active owner, step down so only
     * one window runs the automatic side effects.
     */
    if (controlPlaneChanged && this.ownsControlPlaneLease) {
      const currentOwner = readControlPlaneOwner();
      if (currentOwner?.pid !== process.pid && isActiveControlPlaneOwner(currentOwner, Date.now())) {
        this.demoteControlPlaneOwner();
      }
    }

    /*
     * Data-plane owners need the same watcher-driven demotion as the control
     * plane. Merely preventing the next refresh leaves sockets from the previous
     * owner alive and lets ports become permanently split across windows.
     */
    if (logicalRouterChanged && this.ownsLogicalRouterLease) {
      const currentOwner = readLogicalRouterOwner();
      if (currentOwner?.pid !== process.pid && isActiveLogicalRouterOwner(currentOwner, Date.now())) {
        void this.demoteLogicalRouterOwner();
      }
    }
    if (browserNetworkProxyChanged && this.ownsBrowserNetworkProxyLease) {
      const currentOwner = readBrowserNetworkProxyOwner();
      if (currentOwner?.pid !== process.pid && isActiveBrowserNetworkProxyOwner(currentOwner, Date.now())) {
        void this.demoteBrowserNetworkProxyOwner();
      }
    }

    const shouldRefreshControl =
      controlPlaneChanged &&
      !this.ownsControlPlaneLease &&
      !isActiveControlPlaneOwner(readControlPlaneOwner(), Date.now());
    const shouldRefreshLogical =
      logicalRouterChanged &&
      !this.ownsLogicalRouterLease &&
      !isActiveLogicalRouterOwner(readLogicalRouterOwner(), Date.now());
    const shouldRefreshBrowser =
      browserNetworkProxyChanged &&
      !this.ownsBrowserNetworkProxyLease &&
      !isActiveBrowserNetworkProxyOwner(readBrowserNetworkProxyOwner(), Date.now());

    if (shouldRefreshLogical) {
      void this.syncLogicalPortRouters();
    }

    if (shouldRefreshBrowser) {
      this.browserNetworkProxy.retryFailedEndpointsNow();
      void this.syncBrowserNetworkProxies();
    }

    if (shouldRefreshControl) {
      void this.startControlPlaneOwnerIfAvailable();
    }

    if (controlPlaneChanged) {
      this.localChangeEvents.emit();
    }

    if (shouldRefreshLogical || shouldRefreshBrowser) {
      this.scheduleOwnerLeaseHandoffRetry(shouldRefreshLogical, shouldRefreshBrowser);
    }
  }

  /**
   * Retries shortly after a handoff signal because the old owner may release
   * its lease before every async listener close has fully freed the port.
   */
  private scheduleOwnerLeaseHandoffRetry(refreshLogical: boolean, refreshBrowser: boolean): void {
    this.ownerLeaseHandoffRetryLogicalQueued ||= refreshLogical;
    this.ownerLeaseHandoffRetryBrowserQueued ||= refreshBrowser;

    if (this.ownerLeaseHandoffRetryTimer !== undefined) {
      return;
    }

    this.ownerLeaseHandoffRetryTimer = setTimeout(() => {
      const shouldRefreshLogical = this.ownerLeaseHandoffRetryLogicalQueued;
      const shouldRefreshBrowser = this.ownerLeaseHandoffRetryBrowserQueued;
      this.ownerLeaseHandoffRetryTimer = undefined;
      this.ownerLeaseHandoffRetryLogicalQueued = false;
      this.ownerLeaseHandoffRetryBrowserQueued = false;

      if (shouldRefreshLogical) {
        void this.syncLogicalPortRouters();
      }

      if (shouldRefreshBrowser) {
        this.browserNetworkProxy.retryFailedEndpointsNow();
        void this.syncBrowserNetworkProxies();
      }
    }, OWNER_LEASE_HANDOFF_RETRY_DELAY_MS);
  }

  /** Starts a stat-only fallback poll for terminal hook marker changes. */
  private startTerminalAttachmentMarkerPolling(): void {
    if (this.terminalAttachmentMarkerPollTimer !== undefined) {
      return;
    }

    void this.refreshTerminalAttachmentsWhenMarkersChanged();
    this.scheduleNextTerminalAttachmentMarkerPoll();
  }

  /**
   * Polls fast only around recent attachment activity. Steady state relies on
   * the native and VS Code marker watchers, so the fallback ticks slowly
   * instead of statting the marker directory twice per second forever.
   */
  private scheduleNextTerminalAttachmentMarkerPoll(): void {
    const withinBurstWindow = Date.now() < this.terminalAttachmentRefreshBurstUntilMs;
    const delayMs = withinBurstWindow
      ? TERMINAL_ATTACHMENT_MARKER_POLL_INTERVAL_MS
      : TERMINAL_ATTACHMENT_MARKER_POLL_IDLE_INTERVAL_MS;

    this.terminalAttachmentMarkerPollTimer = setTimeout(() => {
      this.terminalAttachmentMarkerPollTimer = undefined;
      void this.refreshTerminalAttachmentsWhenMarkersChanged().finally(() => {
        if (this.ownsControlPlaneLease && this.terminalAttachmentMarkerPollTimer === undefined) {
          this.scheduleNextTerminalAttachmentMarkerPoll();
        }
      });
    }, delayMs);
    this.terminalAttachmentMarkerPollTimer.unref?.();
  }

  /** Schedules a short refresh burst so process-table discovery can catch up to the shell marker. */
  private scheduleTerminalAttachmentRefreshBurst(networkIds: readonly string[] = []): void {
    this.terminalAttachmentRefreshBurstUntilMs = Date.now() + TERMINAL_ATTACHMENT_REFRESH_BURST_WINDOW_MS;
    this.notifyRoutingActivity();
    for (const networkId of networkIds) {
      this.terminalAttachmentComposeRefreshNetworkIds.add(networkId);
    }
    this.scheduleTerminalAttachmentRefresh(TERMINAL_ATTACHMENT_REFRESH_DEBOUNCE_MS);
  }

  /** Reads the changed marker row when the filesystem watcher provides a file name. */
  private async scheduleTerminalAttachmentRefreshBurstForMarkerName(markerName: string): Promise<void> {
    const markerPath = path.join(this.getTerminalAttachmentMarkerDirectoryPath(), markerName);
    const marker = await this.readManualTerminalAttachmentMarker(markerPath);
    this.scheduleTerminalAttachmentRefreshBurst(marker === undefined ? [] : [marker.networkId]);
  }

  private scheduleTerminalAttachmentRefresh(delayMs: number): void {
    if (this.terminalAttachmentRefreshTimer !== undefined) {
      return;
    }

    this.terminalAttachmentRefreshTimer = setTimeout(() => {
      this.terminalAttachmentRefreshTimer = undefined;
      void this.runTerminalAttachmentRefreshBurstStep();
    }, delayMs);
    this.terminalAttachmentRefreshTimer.unref?.();
  }

  private async runTerminalAttachmentRefreshBurstStep(): Promise<void> {
    const refreshNetworkIds = [...this.terminalAttachmentComposeRefreshNetworkIds];
    this.terminalAttachmentComposeRefreshNetworkIds.clear();

    if (refreshNetworkIds.length > 0) {
      await this.reconcileComposeAttachmentPublishedPorts({
        force: true,
        coalesceForce: true,
        networkIds: refreshNetworkIds,
      }).catch(() => undefined);
      await this.writeComposeProjectRoutingFile({
        forceComposeOverrideRefresh: true,
        networkIds: refreshNetworkIds,
      }).catch(() => undefined);
    }

    await this.refreshTerminals().catch(() => []);
    if (Date.now() < this.terminalAttachmentRefreshBurstUntilMs) {
      this.scheduleTerminalAttachmentRefresh(TERMINAL_ATTACHMENT_REFRESH_BURST_INTERVAL_MS);
    }
  }

  /**
   * Reads only names, sizes, and mtimes until a marker changes. Full marker
   * parsing and process-table scans happen only when this cheap signature moves.
   */
  private async refreshTerminalAttachmentsWhenMarkersChanged(): Promise<void> {
    const state = await this.readTerminalAttachmentMarkerState();
    if (state.signature === this.terminalAttachmentMarkerSignature) {
      return;
    }

    const changedNetworkIds = changedTerminalAttachmentMarkerNetworkIds(this.terminalAttachmentMarkerRows, state.rows);
    this.terminalAttachmentMarkerSignature = state.signature;
    this.terminalAttachmentMarkerRows = state.rows;
    this.scheduleTerminalAttachmentRefreshBurst(changedNetworkIds);
  }

  private async readTerminalAttachmentMarkerSignature(): Promise<string> {
    return (await this.readTerminalAttachmentMarkerState()).signature;
  }

  private async readTerminalAttachmentMarkerState(): Promise<TerminalAttachmentMarkerState> {
    const markerDirectory = this.getTerminalAttachmentMarkerDirectoryPath();
    const entries = await fs.readdir(markerDirectory, { withFileTypes: true }).catch(() => []);
    const previousRowsByPath = new Map(this.terminalAttachmentMarkerRows.map((row) => [row.filePath, row]));
    const rows = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".tsv"))
        .map(async (entry) => {
          const filePath = path.join(markerDirectory, entry.name);
          const stats = await fs.stat(filePath).catch(() => undefined);
          if (stats === undefined) {
            return {
              filePath,
              signature: `${entry.name}:missing`,
            };
          }

          const signature = `${entry.name}:${stats.size}:${Math.trunc(stats.mtimeMs)}`;
          // Marker contents are immutable for a given size+mtime, so the poll
          // stays stat-only until a marker actually changes on disk.
          const previousRow = previousRowsByPath.get(filePath);
          if (previousRow !== undefined && previousRow.signature === signature) {
            return previousRow;
          }

          const marker = await this.readManualTerminalAttachmentMarker(filePath);
          return {
            filePath,
            signature,
            ...(marker !== undefined ? { networkId: marker.networkId } : {}),
          };
        }),
    );

    const sortedRows = rows.sort((left, right) => left.filePath.localeCompare(right.filePath));
    return {
      signature: sortedRows.map((row) => row.signature).join("\n"),
      rows: sortedRows,
    };
  }

  /** Rewrites compose route rows when Docker changed a running container's host port. */
  private async reconcileComposeAttachmentPublishedPorts(
    options: BackgroundRefreshOptions = {},
  ): Promise<void> {
    if (options.background === true && !this.ownsControlPlaneLease) {
      return;
    }

    if (
      options.background === true &&
      options.force !== true &&
      this.lastComposeAttachmentReconcileAtMs > 0 &&
      Date.now() - this.lastComposeAttachmentReconcileAtMs < this.backgroundContainerRefreshIntervalMs()
    ) {
      return;
    }

    if (
      options.coalesceForce === true &&
      options.force === true &&
      this.lastComposeAttachmentReconcileAtMs > 0 &&
      Date.now() - this.lastComposeAttachmentReconcileAtMs < FORCED_COMPOSE_RECONCILE_COALESCE_MS
    ) {
      return;
    }

    if (this.composeAttachmentReconcileInFlight !== undefined) {
      return this.composeAttachmentReconcileInFlight;
    }

    const releaseSharedRefresh =
      options.background === true && options.sharedRefreshAcquired !== true
        ? tryAcquireSharedBackgroundContainerRefreshSlot(this.backgroundContainerRefreshIntervalMs())
        : undefined;

    if (
      options.background === true &&
      options.sharedRefreshAcquired !== true &&
      releaseSharedRefresh === undefined
    ) {
      return;
    }

    this.composeAttachmentReconcileInFlight = this.reconcileComposeAttachmentPublishedPortsExclusive(options).finally(() => {
      this.composeAttachmentReconcileInFlight = undefined;
      releaseSharedRefresh?.();
    });

    return this.composeAttachmentReconcileInFlight;
  }

  /** Performs one serialized live compose endpoint reconciliation pass. */
  private async reconcileComposeAttachmentPublishedPortsExclusive(options: BackgroundRefreshOptions = {}): Promise<void> {
    this.lastComposeAttachmentReconcileAtMs = Date.now();

    if (this.processService === undefined) {
      return;
    }

    const attachments = this.registry
      .getSnapshot()
      .composeAttachments.filter(isRestorableComposeAttachment);

    /*
     * Background ticks with no compose attachments and no compose rows in the
     * cached daemon snapshot have nothing to reconcile or clean. Skipping the
     * daemon poke here keeps an idle workspace from forcing agent refreshes.
     * Foreground and startup passes still inspect the daemon unconditionally,
     * which is what cleans stale rows left by an older extension session.
     */
    if (
      options.background === true &&
      attachments.length === 0 &&
      !this.processService.getSnapshot().processes.some((process) => process.source === "compose")
    ) {
      return;
    }

    if (options.skipProcessSnapshotRefresh !== true) {
      await this.refreshComposeRouteProcessSnapshot();
    }
    await this.removeOrphanComposeRouteProcesses(attachments);
    const targetAttachments = filterComposeAttachmentsByNetworkIds(attachments, options.networkIds);

    if (targetAttachments.length === 0) {
      return;
    }

    const settings = readContainerRuntimeSettings();
    const discoverySessions = options.discoverySessions ?? new Map<string, Promise<ContainerServiceDiscoverySession | undefined>>();

    for (const attachment of targetAttachments) {
      const shouldRefreshPorts = shouldRefreshComposePublishedPortsFromRuntime(attachment, options);
      const shouldRefreshMappings = shouldRefreshComposeContainerMappingsFromRuntime(attachment, options);
      const runtimeSettings = containerRuntimeSettingsForAttachment(settings, attachment);
      const discoverySession = shouldRefreshPorts || shouldRefreshMappings
        ? await this.getContainerDiscoverySession(runtimeSettings, discoverySessions)
        : undefined;
      let livePorts: readonly ComposePublishedPort[] | undefined;
      let liveDiscoveryError: string | undefined;
      if (shouldRefreshPorts) {
        try {
          livePorts = discoverySession?.listLiveComposePublishedPorts(
            composeRuntimeProjectName(attachment),
            attachment.composeFiles,
            attachment.ports,
          ) ?? [];
        } catch (error) {
          liveDiscoveryError = error instanceof Error ? error.message : String(error);
        }
      }
      const refreshedMutation = shouldRefreshMappings
        ? await this.refreshComposeContainerMappings(attachment, discoverySession)
        : attachment.mutation;
      const overrideRestoredAttachment = await this.reconcileComposeOverrideFileForAttachment(
        {
          ...attachment,
          ...(refreshedMutation !== undefined ? { mutation: refreshedMutation } : {}),
        },
      );
      if (overrideRestoredAttachment.status === "error") {
        await this.removeComposeRouteProcesses(overrideRestoredAttachment, overrideRestoredAttachment.ports);
        continue;
      }
      const ports = shouldRefreshPorts && livePorts !== undefined
        ? mergeComposePortsWithLiveRoutes(
            overrideRestoredAttachment.ports,
            await this.replaceComposeRouteProcesses(overrideRestoredAttachment, livePorts),
          )
        : await this.ensureComposeRouteProcesses(overrideRestoredAttachment, overrideRestoredAttachment.ports);
      const syncedMutation = syncComposeMutationHiddenPorts(overrideRestoredAttachment.mutation, ports);
      const nextAttachment = {
        ...overrideRestoredAttachment,
        ports,
        ...(syncedMutation !== undefined ? { mutation: syncedMutation } : {}),
        status: "attached" as const,
        errorMessage: liveDiscoveryError,
      };

      if (!composeAttachmentRuntimeStateChanged(attachment, nextAttachment)) {
        continue;
      }

      this.registry.updateComposeAttachment(nextAttachment);
    }

    void this.syncLogicalPortRouters();
  }

  /**
   * Loads the daemon snapshot before compose route cleanup runs.
   *
   * The daemon registry is disposable runtime state and may already contain
   * stale compose rows from an older extension session. Startup must inspect it
   * before writing route files or opening routers, otherwise old cross-network
   * lifecycle routes can survive until a later background refresh.
   */
  private async refreshComposeRouteProcessSnapshot(): Promise<void> {
    if (this.processService === undefined) {
      return;
    }
    if (usesLoopbackAddressOnlyRouting(readPortManagerSettings())) {
      return;
    }

    await this.processService.start().catch(() => undefined);
    await this.processService.refresh().catch(() => undefined);
  }

  /**
   * Removes daemon compose rows that no longer have a persisted attachment.
   *
   * Native Docker/Podman shims can recover compose routing from the daemon
   * route table when their scoped TSV file is missing. That fallback must not
   * resurrect stale rows from a logical network that no longer owns the runtime
   * compose project, otherwise lifecycle commands can hit another network's
   * clone.
   */
  private async removeOrphanComposeRouteProcesses(attachments: readonly ComposeAttachment[]): Promise<void> {
    if (this.processService === undefined) {
      return;
    }
    if (usesLoopbackAddressOnlyRouting(readPortManagerSettings())) {
      return;
    }

    const activeRouteKeys = new Set<string>();
    for (const attachment of attachments) {
      for (const port of attachment.ports) {
        activeRouteKeys.add(composeRouteProcessKey(attachment.networkId, port.logicalPort));
      }
    }

    const snapshot = this.processService.getSnapshot();
    const orphanProcessIds = snapshot.processes
      .filter(
        (process) =>
          process.source === "compose" &&
          !activeRouteKeys.has(composeRouteProcessKey(process.networkId, process.requestedPort)),
      )
      .map((process) => process.id);

    await Promise.all(
      orphanProcessIds.map((processId) => this.processService!.removeProcess(processId).catch(() => undefined)),
    );
  }

  /**
   * Replaces daemon compose rows from the live runtime endpoint set.
   *
   * Persisted attachment rows are desired routing state, not proof that a
   * container is up. When live ports exist, publish replacement rows before
   * deleting old rows so route/claim files never expose an empty ownership
   * window to DB and broker clients that connect immediately after compose up.
   * An empty live result is treated as a transient Docker/Podman visibility gap,
   * not a detach signal; explicit detach/remove paths own route deletion.
   */
  private async replaceComposeRouteProcesses(
    attachment: ComposeAttachment,
    livePorts: readonly ComposePublishedPort[],
  ): Promise<readonly ComposePublishedPort[]> {
    if (this.processService === undefined) {
      return livePorts.map(dropComposeProcessId);
    }
    if (usesLoopbackAddressOnlyRouting(readPortManagerSettings())) {
      return livePorts.map(dropComposeProcessId);
    }

    if (livePorts.length === 0) {
      return this.ensureComposeRouteProcesses(attachment, attachment.ports);
    }

    await this.processService.start();
    const cwd = composeAttachmentWorkingDirectory(attachment);
    const registeredPorts: ComposePublishedPort[] = [];

    try {
      for (const port of livePorts) {
        const process = await this.processService.registerExistingProcess(
          buildComposeRegisteredProcessInput(attachment, port, cwd),
        );

        registeredPorts.push({
          ...port,
          processId: process.id,
        });
      }
    } catch (error) {
      for (const port of registeredPorts) {
        if (port.processId !== undefined) {
          await this.processService.removeProcess(port.processId).catch(() => undefined);
        }
      }
      throw error;
    }

    const registeredProcessIds = new Set<string>();
    for (const port of registeredPorts) {
      if (port.processId !== undefined) {
        registeredProcessIds.add(port.processId);
      }
    }

    await this.removeComposeRouteProcesses(attachment, attachment.ports, registeredProcessIds);

    return registeredPorts;
  }

  /**
   * Rehydrates daemon-owned compose rows from persisted attachment state.
   *
   * The daemon keeps routing in memory, while compose attachments are durable VS
   * Code state. After a daemon restart the attachment object can be unchanged
   * even though all compose process rows disappeared, so convergence must compare
   * against the daemon snapshot and re-register missing rows explicitly.
   */
  private async ensureComposeRouteProcessesForAttachments(
    attachments: readonly ComposeAttachment[],
  ): Promise<void> {
    for (const attachment of attachments) {
      const ports = await this.ensureComposeRouteProcesses(attachment, attachment.ports);
      if (!composePortsChanged(attachment.ports, ports)) {
        continue;
      }

      const syncedMutation = syncComposeMutationHiddenPorts(attachment.mutation, ports);
      this.registry.updateComposeAttachment({
        ...attachment,
        ports,
        ...(syncedMutation !== undefined ? { mutation: syncedMutation } : {}),
        status: "attached",
        errorMessage: undefined,
      });
    }
  }

  /** Registers missing persisted compose rows without forcing a Docker runtime poll. */
  private async ensureComposeRouteProcesses(
    attachment: ComposeAttachment,
    ports: readonly ComposePublishedPort[],
  ): Promise<readonly ComposePublishedPort[]> {
    const processService = this.processService;
    if (processService === undefined) {
      return ports;
    }
    if (usesLoopbackAddressOnlyRouting(readPortManagerSettings())) {
      return ports.map(dropComposeProcessId);
    }

    if (ports.length === 0) {
      await this.removeComposeRouteProcesses(attachment, attachment.ports);
      return [];
    }

    await processService.start();
    const cwd = composeAttachmentWorkingDirectory(attachment);
    // Mutable daemon snapshot mirror extended as missing rows are re-registered.
    let snapshotProcesses = [...processService.getSnapshot().processes];
    const registeredPorts: ComposePublishedPort[] = [];
    // Rows that should remain attached to this compose route after reconciliation.
    const registeredProcessIds = new Set<string>();
    // Rows created during this pass so a partial registration failure can roll back.
    const createdProcessIds: string[] = [];

    try {
      for (const port of ports) {
        const existingProcess = findComposeProcessForPort(snapshotProcesses, attachment, port);
        if (existingProcess !== undefined) {
          registeredProcessIds.add(existingProcess.id);
          registeredPorts.push({
            ...port,
            processId: existingProcess.id,
          });
          continue;
        }

        const process = await processService.registerExistingProcess(
          buildComposeRegisteredProcessInput(attachment, port, cwd),
        );
        createdProcessIds.push(process.id);
        registeredProcessIds.add(process.id);
        snapshotProcesses = [...snapshotProcesses, process];
        registeredPorts.push({
          ...port,
          processId: process.id,
        });
      }
    } catch (error) {
      await Promise.all(
        createdProcessIds.map((processId) => processService.removeProcess(processId).catch(() => undefined)),
      );
      throw error;
    }

    await this.removeComposeRouteProcesses(attachment, attachment.ports, registeredProcessIds);
    return registeredPorts;
  }

  /** Refreshes clone container id rewrites without changing attach policy state. */
  private async refreshComposeContainerMappings(
    attachment: ComposeAttachment,
    discoverySession: ContainerServiceDiscoverySession | undefined,
  ): Promise<ComposePortMutationState | undefined> {
    const mutation = attachment.mutation;
    if (
      mutation === undefined ||
      (mutation.mode !== "clone" && mutation.mode !== "copy") ||
      mutation.containerMappings === undefined ||
      mutation.containerMappings.length === 0
    ) {
      return mutation;
    }

    if (discoverySession === undefined) {
      return mutation;
    }

    const containerMappings = await discoverySession
      .refreshComposeContainerMappings(
        mutation.originalProjectName,
        mutation.attachedProjectName,
        mutation.composeFiles,
        mutation.services,
        mutation.containerMappings,
      )
      .catch(() => mutation.containerMappings);

    return {
      ...mutation,
      containerMappings,
    };
  }

  /** Removes stale daemon rows after replacement rows are safely published. */
  private async removeComposeRouteProcesses(
    attachment: ComposeAttachment,
    ports: readonly ComposePublishedPort[],
    preserveProcessIds: ReadonlySet<string> = new Set<string>(),
  ): Promise<void> {
    if (this.processService === undefined) {
      return;
    }
    if (usesLoopbackAddressOnlyRouting(readPortManagerSettings())) {
      return;
    }

    const processIds = new Set<string>();
    for (const port of ports) {
      if (port.processId !== undefined && !preserveProcessIds.has(port.processId)) {
        processIds.add(port.processId);
      }
    }

    const snapshot = this.processService.getSnapshot();
    for (const process of snapshot.processes) {
      if (!preserveProcessIds.has(process.id) && ports.some((port) => isComposeProcessForPort(process, attachment, port))) {
        processIds.add(process.id);
      }
    }

    await Promise.all(
      [...processIds].map((processId) => this.processService!.removeProcess(processId).catch(() => undefined)),
    );
  }

  /**
   * Resolves a network-owned host binding to the live process port. The binding
   * stores the network-local logical port, while the daemon snapshot carries the
   * current actual port assigned by the native hook.
   */
  private async resolveHostExposureTarget(exposure: HostPortExposure): Promise<HostPortProxyTarget> {
    const network = this.registry.getNetwork(exposure.networkId);
    if (network?.runtimeKind === "container") {
      return toHostPortProxyTarget(await this.containerRuntime.resolveExposureTarget(exposure));
    }

    const route = await this.findNetworkRoute(exposure.networkId, exposure.targetPort);

    if (route !== undefined) {
      return {
        host: route.host,
        port: route.actualPort,
      };
    }

    return {
      host: exposure.targetAddress,
      port: exposure.targetPort,
    };
  }

  /** Resolves a DNS-alias TCP gateway listener to the current network route. */
  private async resolveHostGatewayTarget(exposure: HostPortExposure): Promise<HostPortProxyTarget> {
    const route = await this.findNetworkRoute(exposure.networkId, exposure.hostPort);
    if (route !== undefined && isLiveListenRoute(route)) {
      return {
        host: route.host,
        port: route.actualPort,
      };
    }

    return {
      host: exposure.targetAddress,
      port: exposure.targetPort,
    };
  }

  /**
   * Resolves a browser alias request to the current network-local web server.
   * The HTTP proxy rewrites headers, while this method only chooses the live
   * socket target from the daemon route table.
   */
  private async resolveBrowserNetworkProxyTarget(
    endpoint: Pick<BrowserNetworkProxyEndpoint, "networkId" | "logicalPort"> &
      Partial<Pick<BrowserNetworkProxyEndpoint, "id">>,
  ): Promise<BrowserNetworkProxyTarget> {
    // Host exposures keep their own resolution chain (container runtime, then
    // route table, then the persisted static target) instead of the alias one.
    const exposure = endpoint.id === undefined ? undefined : this.browserProxyExposureByEndpointId.get(endpoint.id);
    if (exposure !== undefined) {
      const exposureTarget = await this.resolveHostExposureTarget(exposure);
      return {
        host: normalizeBrowserProxyTargetHost(exposureTarget.host),
        port: exposureTarget.port,
      };
    }

    const indexedTarget = this.findBrowserProxyRouteTarget(endpoint.networkId, endpoint.logicalPort);
    if (indexedTarget !== undefined) {
      return indexedTarget;
    }

    // Compose ports are published to a docker host port, not the route table.
    const composeTarget = this.browserProxyComposeTargetByEndpointId.get(
      browserNetworkProxyEndpointId(endpoint.networkId, endpoint.logicalPort),
    );
    if (composeTarget !== undefined) {
      return composeTarget;
    }

    const route = await this.findNetworkRoute(endpoint.networkId, endpoint.logicalPort);
    if (route === undefined || !isLiveListenRoute(route)) {
      const fallbackTarget = await this.findBrowserProxyFallbackListenerTarget(endpoint.networkId, endpoint.logicalPort);
      if (fallbackTarget !== undefined) {
        return fallbackTarget;
      }

      throw new Error(`No browser proxy route for ${endpoint.networkId}:${endpoint.logicalPort}.`);
    }

    return {
      host: route.host,
      port: route.actualPort,
      ...browserProxyTargetProtocolForRoute(route, this.processService?.getSnapshot()?.processes ?? []),
    };
  }

  /** Resolves the common browser proxy path from the current daemon snapshot without async refresh work. */
  private findBrowserProxyRouteTarget(networkId: string, logicalPort: number): BrowserNetworkProxyTarget | undefined {
    const endpointId = browserNetworkProxyEndpointId(networkId, logicalPort);
    const snapshot = this.processService?.getSnapshot();
    if (snapshot === undefined) {
      return this.browserProxyGeneratedRouteTargetByEndpointId.get(endpointId);
    }

    if (snapshot !== this.browserProxyRouteTargetSnapshot) {
      this.browserProxyRouteTargetSnapshot = snapshot;
      this.browserProxyRouteTargetByEndpointId = buildBrowserProxyRouteTargetIndex(snapshot.routes, snapshot.processes);
    }

    return (
      this.browserProxyRouteTargetByEndpointId.get(endpointId) ??
      this.browserProxyGeneratedRouteTargetByEndpointId.get(endpointId)
    );
  }

  /**
   * Package managers sometimes launch dev servers through an absolute runtime
   * path after protected shebang hops have stripped DYLD. Those processes still
   * inherit the terminal's network id, so browser isolation can safely target a
   * same-port live listener without changing the global logical route table.
   */
  private async findBrowserProxyFallbackListenerTarget(
    networkId: string,
    logicalPort: number,
  ): Promise<BrowserNetworkProxyTarget | undefined> {
    // findNetworkRoute already refreshed this snapshot; fallback must inspect
    // that same observation instead of issuing a second OS refresh per miss.
    const listener = await this.findNetworkScopedListener(networkId, logicalPort, undefined, false);
    if (listener === undefined) {
      return undefined;
    }

    return {
      host: normalizeBrowserProxyTargetHost(listener.localAddress),
      port: listener.port,
      ...browserProxyTargetProtocolForListener(listener, this.processService?.getSnapshot()?.processes ?? []),
    };
  }

  private async findNetworkScopedListener(
    networkId: string,
    logicalPort: number,
    targetHost?: string,
    refreshIfMissing = true,
  ): Promise<ListeningPort | undefined> {
    const normalizedTargetHost = targetHost === undefined ? undefined : normalizeEndpointHostKey(targetHost);
    const findInSnapshot = async (snapshot: AgentSnapshot): Promise<ListeningPort | undefined> => {
      for (const listener of snapshot.listeners) {
        if (listener.port !== logicalPort || listener.pid === undefined) {
          continue;
        }

        if (
          normalizedTargetHost !== undefined &&
          normalizeEndpointHostKey(listener.localAddress) !== normalizedTargetHost
        ) {
          continue;
        }

        const listenerNetworkId = await this.processEnvironmentProvider
          .readRoutingNetworkId(listener.pid)
          .catch(() => undefined);
        if (listenerNetworkId === networkId) {
          return listener;
        }
      }

      return undefined;
    };

    const current = await findInSnapshot(this.getAgentSnapshot());
    if (current !== undefined || this.processService === undefined || !refreshIfMissing) {
      return current;
    }

    await this.processService.refresh().catch(() => undefined);
    return findInSnapshot(this.processService.getSnapshot());
  }

  /**
   * Resolves a raw localhost logical-port connection to a forwarding target.
   *
   * The decision is source-first and application-agnostic: attribute the client
   * process to a logical network (native attribution when available, else the
   * process table ancestry and environment), then forward to that network's
   * backend. Clients with no network identity are treated as pure host
   * executions: they did not inherit Port Manager hook state, so the router must
   * not synthesize a global network identity for them.
   */
  private async resolveLogicalPortRouterTarget(
    connection: LogicalPortRouterConnection,
  ): Promise<LogicalPortRouterTarget> {
    const verdict = await this.resolveRouterClientVerdict(connection);

    const attributedNetworkId =
      verdict.networkId !== undefined && verdict.networkId !== GLOBAL_LOGICAL_NETWORK_ID ? verdict.networkId : undefined;

    if (devLogEnabled()) {
      const composeForNet =
        attributedNetworkId !== undefined
          ? this.isComposeLogicalPortForNetwork(attributedNetworkId, connection.logicalPort)
          : "-";
      const composePorts =
        attributedNetworkId !== undefined
          ? this.getComposeLogicalPortsForNetwork(attributedNetworkId).join("|")
          : "-";
      devLog(
        "ts-router",
        `resolve logical_port=${connection.logicalPort} clientPid=${connection.clientPid ?? "?"} ` +
          `clientNet=${connection.clientNetworkId ?? "-"} verdictNet=${verdict.networkId ?? "NONE"} ` +
          `composeForNet=${composeForNet} composePorts=${composePorts}`,
      );
    }

    if (verdict.networkId !== undefined) {
      if (verdict.networkId === GLOBAL_LOGICAL_NETWORK_ID) {
        // The reserved global id marks a hooked but unattached host client. It
        // is not an isolated backend namespace, so use the host-visible policy.
        return this.resolveNonNetworkClientTarget(connection.logicalPort, verdict.clientCwd);
      }
      return this.resolveNetworkClientTarget(verdict.networkId, connection.logicalPort, verdict.processRows);
    }

    return this.resolveNonNetworkClientTarget(connection.logicalPort, verdict.clientCwd);
  }

  /**
   * Classifies one router client into a network or the non-network bucket.
   *
   * The native router already resolves pid/startTime/networkId for most
   * connections; those short-circuit the lsof + process-table path. Results are
   * memoized per client process so repeat connections skip the lookups.
   */
  private async resolveRouterClientVerdict(connection: LogicalPortRouterConnection): Promise<RouterClientVerdict> {
    const nativePid = connection.clientPid;
    const nativeStartTime = connection.clientStartTime;

    // The native network hint and legacy cache come from mutable env/markers.
    // A guarded daemon resolves a fresh OS identity before either can act as
    // authority. Lookup/transport failure is not a reason to use those hints.
    if (this.processService?.getSnapshot().daemon?.authenticatesProcessScopes === true) {
      const client = nativePid === undefined ? await this.tcpConnectionProcessResolver.resolveClientProcess(connection) : undefined;
      const pid = nativePid ?? client?.pid;
      if (pid === undefined) return { processRows: [], clientCwd: client?.cwd };
      const identity = await this.nativeProcessLookup.readProcessIdentity(pid);
      if (identity === undefined || this.processService.resolveProcessScope === undefined) {
        throw new Error("Authenticated router process identity is unavailable.");
      }
      if (process.platform === "darwin" && nativeStartTime !== undefined &&
          nativeStartTime !== String(Math.floor(identity.birth / 1_000_000))) {
        throw new Error("Router process identity changed before scope resolution.");
      }
      const scope = await this.processService.resolveProcessScope(identity);
      if (scope === null) return { processRows: [], clientCwd: client?.cwd };
      if (scope.pid !== identity.pid || scope.birth !== identity.birth || scope.networkId.length === 0) {
        throw new Error("Authenticated router scope does not match its current process.");
      }
      return { networkId: scope.networkId, processRows: [] };
    }

    // Native attribution carried the network id directly (fast path).
    if (connection.clientNetworkId !== undefined && nativePid !== undefined) {
      this.routerVerdictCache.store(nativePid, nativeStartTime, connection.clientNetworkId);
      return { networkId: connection.clientNetworkId, processRows: [] };
    }

    if (nativePid !== undefined) {
      const cached = this.routerVerdictCache.read(nativePid, nativeStartTime);
      if (cached !== undefined) {
        return cached === ROUTER_NON_NETWORK_VERDICT ? { processRows: [] } : { networkId: cached, processRows: [] };
      }
    }

    let pid = nativePid;
    let clientCwd: string | undefined;
    if (pid === undefined) {
      const clientProcess = await this.tcpConnectionProcessResolver.resolveClientProcess(connection);
      pid = clientProcess?.pid;
      clientCwd = clientProcess?.cwd;
    }

    if (pid === undefined) {
      // The peer could not be attributed at all; treat it as non-network for
      // this connection without caching (a later connection may resolve).
      return { processRows: [] };
    }

    // Primary attribution: the native process tracker maps the client to its
    // network from the attached-shell subtree with no env var, and survives
    // fork/daemonize/reparent. Fall back to the process-tree/env resolver.
    const trackedNetworkId = await this.processTracker.queryNetwork(pid);
    if (trackedNetworkId !== undefined) {
      this.routerVerdictCache.store(pid, nativeStartTime, trackedNetworkId);
      return { networkId: trackedNetworkId, processRows: [] };
    }

    const processRows = await this.processTableProvider.list().catch(() => []);
    const networkId = await this.findClientNetworkForRouter(pid, processRows);
    this.routerVerdictCache.store(pid, nativeStartTime, networkId ?? ROUTER_NON_NETWORK_VERDICT);

    return networkId === undefined ? { processRows, clientCwd } : { networkId, processRows };
  }

  /** Resolves the backend for a client attributed to a logical network. */
  private async resolveNetworkClientTarget(
    networkId: string,
    logicalPort: number,
    processRows: readonly ProcessTableRow[],
  ): Promise<LogicalPortRouterTarget> {
    const route = await this.findNetworkRouteForRouter(networkId, logicalPort, processRows);
    if (route !== undefined) {
      return { host: route.host, port: route.actualPort };
    }

    // Compose service containers publish on the per-network loopback with the
    // logical port preserved, and are not hook-tracked so no route row exists.
    // Synthesize that backend rather than failing closed: it is a known network
    // service on a deterministic coordinate, matching the in-process hook's
    // address-only connect rewrite for hooked clients.
    const isComposePort = this.isComposeLogicalPortForNetwork(networkId, logicalPort);

    // Other fixed-protocol ports must fail closed rather than dial a possibly
    // wrong host, matching the in-process hook's connect behavior for them.
    if (this.isFixedProtocolPort(logicalPort) && !isComposePort) {
      throw new Error(`No route for fixed-protocol port ${logicalPort} in ${networkId}; refusing.`);
    }

    // Same-port (loopback-address-only) networks and compose services may have
    // no route row yet, or the server may still be starting. Synthesize the
    // per-network loopback backend and give it a brief grace window before
    // answering.
    const host = loopbackAddressForNetwork(networkId);
    await this.waitForBackendReachable(host, logicalPort);
    return { host, port: logicalPort };
  }

  /**
   * Resolves the target for a client with no network identity.
   *
   * A missing network id here means the client is hookless, host-scoped, or
   * otherwise unattributable, so the connection carries nothing that names a
   * network. The answer is therefore one fixed namespace, never a per-port
   * guess: a live host-global listener first, then the single host default
   * network, then an explicit legacy network-less owner. Anything else is
   * refused, exactly as a closed host port would be.
   */
  private async resolveNonNetworkClientTarget(
    logicalPort: number,
    clientCwd: string | undefined,
  ): Promise<LogicalPortRouterTarget> {
    const settings = readPortManagerSettings();
    const usesHostDefaultNetwork = settings.globalNetwork && usesLoopbackAddressOnlyRouting(settings);
    if (usesHostDefaultNetwork) {
      const globalSamePortTarget = await this.resolveGlobalSamePortClientTarget(logicalPort);
      if (globalSamePortTarget !== undefined) {
        await this.waitForBackendReachable(globalSamePortTarget.host, globalSamePortTarget.port);
        return globalSamePortTarget;
      }

      const hostDefaultGatewayTarget = this.resolveHostDefaultGatewayClientTarget(logicalPort);
      if (hostDefaultGatewayTarget !== undefined) {
        await this.waitForBackendReachable(hostDefaultGatewayTarget.host, hostDefaultGatewayTarget.port);
        return hostDefaultGatewayTarget;
      }
    }

    const ownerRoute = this.findNonNetworkOwnerRoute(logicalPort, clientCwd);
    if (ownerRoute === undefined) {
      if (usesHostDefaultNetwork) {
        this.noteUnselectedHostDefaultRefusal(logicalPort);
      }
      throw new Error(`No non-network owner for localhost:${logicalPort}; refusing.`);
    }

    return { host: ownerRoute.host, port: ownerRoute.actualPort };
  }

  /**
   * Explains, once per setting state, why an identity-less localhost connection
   * was refused although networks serve the port.
   *
   * Without this the refusal looks like a stopped server. The notice stays
   * quiet when the user chose to keep host localhost closed, and when no
   * network serves the port at all, because then nothing could be selected.
   */
  private noteUnselectedHostDefaultRefusal(logicalPort: number): void {
    if (this.hostDefaultNetworkNoticeShown) {
      return;
    }

    const snapshot = this.registry.getSnapshot();
    if (
      snapshot.networks.length < 2 ||
      this.getHostDefaultNetwork() !== undefined ||
      readHostDefaultNetworkSetting()?.toLowerCase() === HOST_DEFAULT_NETWORK_NONE
    ) {
      return;
    }

    // Same eligibility as resolveHostDefaultGatewayClientTarget: compose service
    // ports always, hook-tracked routes only on fixed-protocol ports.
    const servingNetworkIds = new Set<string>();
    for (const attachment of snapshot.composeAttachments) {
      if (
        isRoutableComposeAttachment(attachment) &&
        attachment.ports.some((port) => port.protocol === "tcp" && port.logicalPort === logicalPort)
      ) {
        servingNetworkIds.add(attachment.networkId);
      }
    }
    if (this.isFixedProtocolPort(logicalPort)) {
      for (const route of this.processService?.getSnapshot().routes ?? []) {
        if (
          route.networkId !== undefined &&
          route.networkId !== GLOBAL_LOGICAL_NETWORK_ID &&
          route.logicalPort === logicalPort &&
          isLiveListenRoute(route)
        ) {
          servingNetworkIds.add(route.networkId);
        }
      }
    }
    if (servingNetworkIds.size === 0) {
      return;
    }

    this.hostDefaultNetworkNoticeShown = true;
    void vscode.window
      .showInformationMessage(
        `Port Manager refused a localhost:${logicalPort} connection from a process outside every logical network. ` +
          `${servingNetworkIds.size} ${servingNetworkIds.size === 1 ? "network serves" : "networks serve"} this port, ` +
          "and no host default network is selected.",
        "Select Host Default Network",
      )
      .then(
        (choice) => {
          if (choice !== undefined) {
            void vscode.commands.executeCommand("portManager.selectHostDefaultNetwork");
          }
        },
        () => undefined,
      );
  }

  /**
   * Resolves host-default clients to a hooked global-scope same-port listener.
   *
   * The global network is not an isolated backend namespace, but address-only
   * hooks still bind global dev servers on the deterministic global loopback.
   * Browser and other host-default clients must reach this listener before any
   * user-network fallback, or an unattached host server becomes shadowed by the
   * first Compose attachment that happens to publish the same port.
   */
  private async resolveGlobalSamePortClientTarget(
    logicalPort: number,
  ): Promise<LogicalPortRouterTarget | undefined> {
    const globalLoopbackHost = loopbackAddressForNetwork(GLOBAL_LOGICAL_NETWORK_ID);

    /*
     * The gateway listener for this port is opened from the global route row
     * the hook registers at bind time, so the row is already visible whenever
     * the router accepts a dial here. Listener snapshots lag freshly bound
     * servers by many seconds, which a one-shot client (an OAuth loopback
     * redirect) cannot survive — answer from the route row first and keep the
     * snapshot lookup as the fallback for expired rows.
     */
    const globalRoute = await this.findNetworkRouteForRouter(GLOBAL_LOGICAL_NETWORK_ID, logicalPort, []);
    if (
      globalRoute !== undefined &&
      normalizeEndpointHostKey(globalRoute.host) === normalizeEndpointHostKey(globalLoopbackHost)
    ) {
      if (devLogEnabled()) {
        devLog(
          "ts-router",
          `global-default logical_port=${logicalPort} -> route ${globalRoute.host}:${globalRoute.actualPort}`,
        );
      }
      return { host: globalRoute.host, port: globalRoute.actualPort };
    }

    const listener = await this.findNetworkScopedListener(GLOBAL_LOGICAL_NETWORK_ID, logicalPort, globalLoopbackHost);
    if (listener === undefined) {
      if (devLogEnabled()) {
        devLog("ts-router", `global-default logical_port=${logicalPort} -> MISS (no listener)`);
      }
      return undefined;
    }

    const host = normalizeBrowserProxyTargetHost(listener.localAddress);
    if (host !== globalLoopbackHost) {
      if (devLogEnabled()) {
        devLog(
          "ts-router",
          `global-default logical_port=${logicalPort} host=${host} expected=${globalLoopbackHost} -> MISS (host mismatch)`,
        );
      }
      return undefined;
    }

    if (devLogEnabled()) {
      devLog("ts-router", `global-default logical_port=${logicalPort} -> ${host}:${listener.port}`);
    }
    return { host, port: listener.port };
  }

  /**
   * Selects the raw TCP target used by hookless host clients: the host default
   * network's endpoint for this port, or nothing. Fixed-protocol route
   * candidates mirror the host-local pf redirect policy; compose service
   * candidates are also eligible because they are already explicit host-visible
   * service publications even when the user overrides the fixed-protocol list.
   * A port that only other networks serve stays closed to these clients.
   */
  private resolveHostDefaultGatewayClientTarget(logicalPort: number): LogicalPortRouterTarget | undefined {
    const registrySnapshot = this.registry.getSnapshot();
    const processSnapshot = this.processService?.getSnapshot();
    const isFixedProtocolPort = this.isFixedProtocolPort(logicalPort);
    const routeExposures = isFixedProtocolPort
      ? collectHostGatewayExposures(processSnapshot?.routes ?? [], registrySnapshot.networks, [], []).filter(
          (exposure) => exposure.hostPort === logicalPort,
        )
      : [];
    const composeExposures = collectHostGatewayExposures(
      [],
      registrySnapshot.networks,
      [],
      registrySnapshot.composeAttachments,
    ).filter((exposure) => exposure.hostPort === logicalPort);
    const generatedComposeExposures = this.collectGeneratedComposeHostGatewayExposures(logicalPort);
    const exposures = dedupeHostGatewayExposures([...routeExposures, ...composeExposures, ...generatedComposeExposures]);
    if (exposures.length === 0) {
      if (devLogEnabled()) {
        devLog(
          "ts-router",
          `host-default logical_port=${logicalPort} fixed=${isFixedProtocolPort ? 1 : 0} ` +
            `routeCandidates=${routeExposures.length} composeCandidates=${composeExposures.length} ` +
            `generatedComposeCandidates=${generatedComposeExposures.length} -> MISS (no exposure)`,
        );
      }
      return undefined;
    }

    const hostDefaultNetworkId = this.getHostDefaultNetwork()?.networkId;
    const exposure = selectHostDefaultGatewayExposure(exposures, hostDefaultNetworkId);

    if (exposure === undefined) {
      if (devLogEnabled()) {
        devLog(
          "ts-router",
          `host-default logical_port=${logicalPort} hostDefault=${hostDefaultNetworkId ?? "-"} ` +
            `fixed=${isFixedProtocolPort ? 1 : 0} ` +
            `routeCandidates=${routeExposures.length} composeCandidates=${composeExposures.length} ` +
            `generatedComposeCandidates=${generatedComposeExposures.length} -> MISS (no target)`,
        );
      }
      return undefined;
    }

    const host = exposure.targetAddress.trim().length === 0 ? "127.0.0.1" : exposure.targetAddress;
    if (devLogEnabled()) {
      devLog(
        "ts-router",
        `host-default logical_port=${logicalPort} network=${exposure.networkId} -> ${host}:${exposure.targetPort}`,
      );
    }

    return { host, port: exposure.targetPort };
  }

  /**
   * Recovers host-default compose candidates from generated routing artifacts.
   *
   * The registry is the durable source of truth, but extension reload or storage
   * repair can briefly leave it empty while Docker clones and generated override
   * files are still alive. Router fallback reads only Port Manager-generated TSV
   * rows and the matching `.ports.override.yaml` shape, so arbitrary user Compose
   * YAML is not interpreted here.
   */
  private collectGeneratedComposeHostGatewayExposures(logicalPort: number): readonly HostPortExposure[] {
    const storageDirectory = this.context.globalStorageUri.fsPath;
    let entries: readonly syncFs.Dirent[];
    try {
      entries = syncFs.readdirSync(storageDirectory, { withFileTypes: true });
    } catch {
      return [];
    }

    const overrideFilesByNetwork = new Map<string, Set<string>>();
    for (const entry of entries) {
      if (
        !entry.isFile() ||
        !entry.name.startsWith("compose-project-routing-") ||
        !entry.name.endsWith(".tsv")
      ) {
        continue;
      }

      const routingFilePath = path.join(storageDirectory, entry.name);
      let contents: string;
      try {
        contents = syncFs.readFileSync(routingFilePath, "utf8");
      } catch {
        continue;
      }

      for (const line of contents.split(/\r?\n/)) {
        if (line.trim().length === 0) {
          continue;
        }
        const fields = line.split("\t");
        const networkId = fields[1];
        const overrideFile = fields[fields.length - 1];
        if (
          networkId === undefined ||
          networkId.length === 0 ||
          overrideFile === undefined ||
          !overrideFile.endsWith(".ports.override.yaml") ||
          !path.isAbsolute(overrideFile)
        ) {
          continue;
        }
        const networkOverrides = overrideFilesByNetwork.get(networkId) ?? new Set<string>();
        networkOverrides.add(overrideFile);
        overrideFilesByNetwork.set(networkId, networkOverrides);
      }
    }

    const exposures: HostPortExposure[] = [];
    for (const [networkId, overrideFiles] of overrideFilesByNetwork) {
      for (const overrideFile of overrideFiles) {
        exposures.push(...collectGeneratedComposeOverrideExposures(networkId, overrideFile, logicalPort));
      }
    }

    return dedupeHostGatewayExposures(exposures);
  }

  /** Finds the network-less relocated listen route that owns a logical port. */
  private findNonNetworkOwnerRoute(logicalPort: number, clientCwd: string | undefined): LogicalPortRoute | undefined {
    const snapshot = this.processService?.getSnapshot();
    if (snapshot === undefined) {
      return undefined;
    }

    return selectNonNetworkOwnerRoute(snapshot.routes, logicalPort, clientCwd);
  }

  /** True when a logical port number is a fixed-protocol port per user settings. */
  private isFixedProtocolPort(logicalPort: number): boolean {
    return readPortManagerSettings().fixedProtocolPorts.includes(logicalPort);
  }

  /** Waits briefly for a synthesized backend to accept, swallowing failures. */
  private async waitForBackendReachable(host: string, port: number): Promise<void> {
    const deadline = Date.now() + ROUTER_LATE_BACKEND_PROBE_BUDGET_MS;
    for (;;) {
      if (await this.isBackendReachable(host, port)) {
        return;
      }
      if (Date.now() >= deadline) {
        return;
      }
      await delay(ROUTER_LATE_BACKEND_PROBE_INTERVAL_MS);
    }
  }

  /** Attempts one short TCP connect to test backend reachability. */
  private isBackendReachable(host: string, port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.connect({ host, port });
      let settled = false;
      const settle = (reachable: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        socket.destroy();
        resolve(reachable);
      };

      socket.setTimeout(ROUTER_LATE_BACKEND_PROBE_CONNECT_TIMEOUT_MS);
      socket.once("connect", () => settle(true));
      socket.once("timeout", () => settle(false));
      socket.once("error", () => settle(false));
    });
  }

  /**
   * Clears verdicts when the attachment set changes so a newly attached (or
   * detached) client is reclassified immediately instead of after TTL. The
   * attachment signature guards against unrelated registry churn (compose
   * heartbeats, host exposures) clearing the cache needlessly.
   */
  private invalidateRouterVerdictsOnAttachmentChange(): void {
    const signature = this.registry
      .getSnapshot()
      .attachments.map((attachment) => `${attachment.id}:${attachment.status}:${attachment.networkId ?? ""}`)
      .sort()
      .join("|");
    if (signature === this.lastRouterAttachmentSignature) {
      return;
    }

    this.lastRouterAttachmentSignature = signature;
    this.routerVerdictCache.clear();
  }

  /**
   * Declares the attached shell roots to the native process tracker so it can
   * attribute their subtrees to networks without an injected env var, surviving
   * fork/daemonize/reparent. Root pids are valid host-wide, so a single tracker
   * covers every attached terminal.
   *
   * ONLY isolated (hooked-terminal) roots are declared. `logical`-mode
   * attachments — the VS Code window process (rootPid = this extension host) and
   * manual `attachProcessToNetwork` — are client-only: they cannot hook a server
   * subtree, and they are SHARED COMMON ANCESTORS. The tracker attributes by
   * ancestry with no ambiguity guard (pm_resolve_pid_network walks up to a
   * tracked ancestor), so tracking a shared ancestor collapses processes of
   * OTHER networks into one — the source of cross-network isolation loss. Client
   * classification for those attachments still works through the ambiguity-
   * guarded TS resolver (findAttachedNetworkForPid / resolveProcessTreeNetworkLabel),
   * which is the correct layer for a shared ancestor.
   */
  private syncProcessTrackerRoots(): void {
    const roots = new Map<number, string>();
    for (const attachment of this.registry.getSnapshot().attachments) {
      if (
        attachment.status === "attached" &&
        attachment.mode !== "logical" &&
        Number.isInteger(attachment.rootPid) &&
        attachment.rootPid > 0
      ) {
        roots.set(attachment.rootPid, attachment.networkId);
      }
    }
    this.processTracker.syncTrackedRoots(roots);
  }

  /** Opens localhost routers for live logical routes that unhooked clients may need. */
  private async syncLogicalPortRouters(): Promise<void> {
    if (this.logicalRouterSyncInFlight !== undefined) {
      this.logicalRouterSyncQueued = true;
      return this.logicalRouterSyncInFlight;
    }

    this.logicalRouterSyncInFlight = this.syncLogicalPortRoutersQueued().finally(() => {
      this.logicalRouterSyncInFlight = undefined;
    });

    return this.logicalRouterSyncInFlight;
  }

  /**
   * Detects dev servers that escaped the preload through a version-manager/shell
   * shim (network-scoped but bound to 0.0.0.0 unhooked) and asks a hooked
   * ancestor to relaunch them hooked. Opt-in and destructive (kills+respawns the
   * detected process), so it is gated on `escapedServerRespawn` and guarded hard
   * against false positives: only a wildcard bind, scoped to an ATTACHED
   * network, on a routable non-fixed port, with no live hooked route, qualifies.
   */
  private async detectAndRespawnEscapedServers(): Promise<void> {
    if (this.processService === undefined || !readPortManagerSettings().escapedServerRespawn) {
      return;
    }
    const nowMs = Date.now();
    if (nowMs - this.lastEscapedRespawnScanAtMs < ESCAPED_RESPAWN_SCAN_MIN_INTERVAL_MS) {
      return;
    }
    this.lastEscapedRespawnScanAtMs = nowMs;

    const snapshot = this.processService.getSnapshot();
    const networkIds = new Set(this.registry.getSnapshot().networks.map((network) => network.id));
    const fixedProtocolPorts = new Set(readPortManagerSettings().fixedProtocolPorts);

    // Ports that still carry a wildcard (escaped) TCP listener this scan. A guard
    // whose port has left this set has converged or vanished and is cleared below
    // so a later legitimate relaunch on that port can be re-hooked from scratch.
    const escapedPorts = new Set<number>();

    for (const listener of snapshot.listeners) {
      const pid = listener.pid;
      if (
        listener.protocol !== "tcp" ||
        pid === undefined ||
        !isWildcardBindAddress(listener.localAddress) ||
        !isTcpPort(listener.port) ||
        fixedProtocolPorts.has(listener.port)
      ) {
        continue;
      }
      // Record before capture so a capture failure still holds the guard (a still
      // escaped target must not have its attempt counter reset by a transient miss).
      escapedPorts.add(listener.port);

      const details = await this.nativeProcessLookup.captureProcess(pid).catch(() => undefined);
      if (
        details?.networkId === undefined ||
        !networkIds.has(details.networkId) ||
        details.argv === undefined ||
        details.argv.length === 0 ||
        !details.argv[0].startsWith("/") ||
        details.ancestorPids.length === 0
      ) {
        continue;
      }

      // Ownership is scoped to (networkId, port): two networks sharing a port
      // range must never mask each other. A live hooked route for THIS network's
      // port means the target converged — clear its guard and stop.
      const key = `${details.networkId}\t${listener.port}`;
      if (
        snapshot.routes.some(
          (route) =>
            route.actualPort === listener.port &&
            route.networkId === details.networkId &&
            isLiveListenRoute(route) &&
            route.source === "hooked",
        )
      ) {
        this.escapedRespawnStateByKey.delete(key);
        continue;
      }

      const state = this.escapedRespawnStateByKey.get(key) ?? {
        attempts: 0,
        lastAttemptAtMs: 0,
        gaveUp: false,
      };
      if (state.gaveUp) {
        continue;
      }
      if (state.attempts >= ESCAPED_RESPAWN_MAX_ATTEMPTS) {
        // Bounded and done: a target that never becomes hooked is abandoned rather
        // than relaunched forever (each relaunch would kill+spawn and could cascade).
        state.gaveUp = true;
        this.escapedRespawnStateByKey.set(key, state);
        console.warn(
          `[port-manager] giving up re-hooking escaped server on network ${details.networkId} ` +
            `port ${listener.port} after ${state.attempts} attempts; it never became hooked`,
        );
        continue;
      }
      // Exponential backoff between attempts so a slow relaunch is not re-fired
      // before the replacement has had a chance to bind and register a route.
      const backoffMs = Math.min(
        ESCAPED_RESPAWN_BACKOFF_BASE_MS * 2 ** state.attempts,
        ESCAPED_RESPAWN_BACKOFF_MAX_MS,
      );
      if (state.attempts > 0 && nowMs - state.lastAttemptAtMs < backoffMs) {
        continue;
      }

      const line = buildEscapedRespawnLine(pid, details.networkId, details.cwd ?? "", details.argv, details.env ?? []);
      // Count the attempt before the request so a concurrent scan cannot double-fire.
      state.attempts += 1;
      state.lastAttemptAtMs = nowMs;
      this.escapedRespawnStateByKey.set(key, state);
      try {
        // Pass the target network so the daemon routes only to a same-network
        // hooked ancestor and the hook confines its spawn/kill to this scope.
        await this.processService.requestRespawnChild(details.ancestorPids, details.networkId, line);
      } catch {
        // No hooked ancestor with a control channel yet, or the push failed; the
        // attempt cap + backoff bound retries and eventually give up.
      }
    }

    // Clear guards for targets no longer escaped (converged or gone) so a future
    // legitimate relaunch on the same port starts with a fresh attempt budget.
    for (const key of [...this.escapedRespawnStateByKey.keys()]) {
      const port = Number(key.slice(key.indexOf("\t") + 1));
      if (!escapedPorts.has(port)) {
        this.escapedRespawnStateByKey.delete(key);
      }
    }
  }

  /** Runs router reconciliation until one queued refresh has seen the latest snapshot. */
  private async syncLogicalPortRoutersQueued(): Promise<void> {
    do {
      this.logicalRouterSyncQueued = false;
      await this.syncLogicalPortRoutersExclusive();
    } while (this.logicalRouterSyncQueued);
  }

  private async syncLogicalPortRoutersExclusive(): Promise<void> {
    /*
     * Host loopback belongs to processes outside logical networks. Network-owned
     * routes normally stay reachable through hooks, DNS aliases, or browser
     * proxies. Host-side client attachments are the exception: those processes
     * keep dialing 127.0.0.1, so their networks need compatibility listeners.
     */
    const snapshot = this.processService?.getSnapshot();
    const settings = readPortManagerSettings();
    const observedPorts = collectLogicalRouterPorts(
      snapshot?.routes ?? [],
      snapshot?.listeners ?? [],
      this.registry.getSnapshot().attachments,
      {
        gatewayEnabled: settings.logicalPortGateway,
        globalNetworkEnabled: settings.globalNetwork && usesLoopbackAddressOnlyRouting(settings),
        composeLogicalPorts: this.collectAllComposeLogicalPorts(),
      },
    );
    const preserveExisting = !this.hasAuthoritativeDaemonRoutingState();
    // Claims must survive the same incomplete observation as their listeners.
    const logicalPorts = preserveExisting ? [...new Set([...observedPorts, ...this.gatewayClaimPorts])] : observedPorts;

    if (!tryAcquireLogicalRouterOwnerLease()) {
      await this.demoteLogicalRouterOwner();
      return;
    }

    this.ownsLogicalRouterLease = true;
    const ownershipGeneration = this.logicalRouterOwnershipGeneration;
    // Publish claims before opening listeners so a scope-less server that races
    // the router relocates instead of losing the port.
    await this.syncGatewayClaimFiles(logicalPorts).catch(() => undefined);
    if (!this.retainsLogicalRouterOwnership(ownershipGeneration)) {
      await this.demoteLogicalRouterOwner();
      return;
    }

    await this.logicalPortRouter.sync(logicalPorts, {
      preserveExisting,
    }).catch(() => undefined);
    if (!this.retainsLogicalRouterOwnership(ownershipGeneration)) {
      await this.demoteLogicalRouterOwner();
    }
  }

  /**
   * Reconciles the gateway bind-claim files with the ports the router owns.
   *
   * A fresh claim tells the native hook that a scope-less bind to this port must
   * relocate to a high port (becoming the non-network passthrough target). Files
   * are rewritten each sync so their TTL acts as a heartbeat: if this window
   * dies, the claims expire and scope-less binds pass through normally again.
   */
  private syncGatewayClaimFiles(ports: readonly number[]): Promise<void> {
    const desiredPorts = [...ports];
    const operation = this.gatewayClaimSyncTail.then(() => this.syncGatewayClaimFilesExclusive(desiredPorts));
    // A failed best-effort write must not poison later owner-loss cleanup.
    this.gatewayClaimSyncTail = operation.catch(() => undefined);
    return operation;
  }

  private async syncGatewayClaimFilesExclusive(ports: readonly number[]): Promise<void> {
    const desired = new Set(ports);
    const baseRouteTablePath = getDefaultRouteTablePath();
    const expiresAtMs = Date.now() + ROUTE_TABLE_TTL_MS;
    const document = JSON.stringify({ expiresAtMs });

    for (const port of desired) {
      try {
        await fs.writeFile(getRouteTablePathForGatewayClaimPort(port, baseRouteTablePath), document, "utf8");
        this.gatewayClaimPorts.add(port);
      } catch {
        // A missed claim only means the next sync retries; binds pass through meanwhile.
      }
    }

    for (const port of [...this.gatewayClaimPorts]) {
      if (desired.has(port)) {
        continue;
      }
      try {
        await fs.rm(getRouteTablePathForGatewayClaimPort(port, baseRouteTablePath), { force: true });
      } catch {
        // A stale claim file expires on its own via the TTL the hook enforces.
      }
      this.gatewayClaimPorts.delete(port);
    }
  }

  /** Keeps per-network browser entrypoints in sync with running web process rows. */
  private async syncBrowserNetworkProxies(
    options: BrowserNetworkProxySyncOptions = {},
  ): Promise<void> {
    if (this.browserProxyDisposed) return;
    if (options.allowAdministratorPrompt === true) {
      this.browserProxyAdministratorPromptQueued = true;
    }
    if (this.browserProxySyncInFlight !== undefined) {
      this.browserProxySyncQueued = true;
      return this.browserProxySyncInFlight;
    }

    this.browserProxySyncInFlight = this.syncBrowserNetworkProxiesQueued();

    return this.browserProxySyncInFlight;
  }

  /** Runs browser proxy reconciliation until one queued refresh sees the latest snapshot. */
  private async syncBrowserNetworkProxiesQueued(): Promise<void> {
    try {
      do {
        const allowAdministratorPrompt = this.browserProxyAdministratorPromptQueued;
        this.browserProxySyncQueued = false;
        this.browserProxyAdministratorPromptQueued = false;
        await this.syncBrowserNetworkProxiesExclusive({ allowAdministratorPrompt });
      } while (!this.browserProxyDisposed && (this.browserProxySyncQueued || this.browserProxyAdministratorPromptQueued));
    } finally {
      /*
       * Clear the generation in the runner's own continuation. If an external
       * sync arrives after the final queue check, JavaScript cannot interleave
       * it before this assignment, so that caller observes no active runner and
       * starts a fresh generation instead of waiting for Extension Host restart.
       */
      this.browserProxySyncInFlight = undefined;
    }
  }

  private async syncBrowserNetworkProxiesExclusive(
    options: BrowserNetworkProxySyncOptions = {},
  ): Promise<void> {
    const startedAtMs = devLogEnabled() ? Date.now() : undefined;
    const snapshot = this.processService?.getSnapshot();
    const registrySnapshot = this.registry.getSnapshot();
    const networks = registrySnapshot.networks;
    const dnsRecords = this.syncBrowserDnsRecords();

    if (!tryAcquireBrowserNetworkProxyOwnerLease()) {
      await this.demoteBrowserNetworkProxyOwner();
      return;
    }

    this.ownsBrowserNetworkProxyLease = true;
    const ownershipGeneration = this.browserNetworkProxyOwnershipGeneration;
    // DNS publication and TCP listeners use independent sockets. Reconcile
    // the listeners immediately even while a daemon push/reconnect is pending;
    // otherwise a healthy cached DNS answer can reach an unopened proxy port.
    // Stable aliases also survive transient responder bind failures.
    const dnsRunning = this.getBrowserDnsRuntimeState().running;
    const useDnsAlias = dnsRunning || dnsRecords.length > 0;
    if (useDnsAlias) {
      await ensureBrowserDnsLoopbackAliasesReady(dnsRecords).catch(() => undefined);
    }
    if (!this.retainsBrowserNetworkProxyOwnership(ownershipGeneration)) {
      await this.demoteBrowserNetworkProxyOwner();
      return;
    }

    // Route files and process metadata are independent fallback inputs. Read
    // them together instead of adding their latencies before opening sockets.
    const [generatedRoutes, processCommandTextByPid] = await Promise.all([
      this.readGeneratedRouteTableRoutesForNetworks(networks).catch(() => []),
      this.readBrowserProxyProcessCommandTexts(snapshot?.processes ?? []),
    ]);
    const routes = mergeLogicalPortRoutes(snapshot?.routes ?? [], generatedRoutes);
    const processEndpoints = collectBrowserProxyEndpoints(
      snapshot?.processes ?? [],
      networks,
      useDnsAlias,
      processCommandTextByPid,
    );
    if (!this.retainsBrowserNetworkProxyOwnership(ownershipGeneration)) {
      await this.demoteBrowserNetworkProxyOwner();
      return;
    }
    /*
     * Active loopback host exposures ride the sniffing listener so browsers can
     * open https://localhost:<port>; they must stay in the desired endpoint set
     * or reconciliation would retire them between syncs.
     */
    const exposureEndpointPairs = registrySnapshot.exposures.flatMap((exposure) => {
      if (exposure.status !== "active") {
        return [];
      }
      const exposureEndpoint = buildHostExposureBrowserEndpoint(exposure);
      return exposureEndpoint === undefined ? [] : [[exposureEndpoint, exposure] as const];
    });
    this.browserProxyExposureByEndpointId = new Map(
      exposureEndpointPairs.map(([exposureEndpoint, exposure]) => [exposureEndpoint.id, exposure]),
    );
    const hostLocalGatewayPorts = new Set(readPortManagerSettings().fixedProtocolPorts);
    const hostLocalGatewayExposures = collectHostGatewayExposures(
      routes,
      networks,
      [],
      registrySnapshot.composeAttachments,
    );
    // Redirect only into the host default network, the same single network the
    // gateway resolver uses, so both localhost paths agree. A live global
    // listener always wins. Redirect sniffers live on the hidden alias rather
    // than the browser alias.
    const hostLocalGatewayRedirects = selectHostLocalGatewayRedirects(
      hostLocalGatewayExposures,
      hostLocalGatewayPorts,
      this.getHostDefaultNetwork()?.networkId,
      collectGlobalSamePortListenerPorts(snapshot?.listeners ?? []),
    );
    const observedEndpoints = mergeBrowserProxyEndpoints(
      exposureEndpointPairs.map(([exposureEndpoint]) => exposureEndpoint),
      mergeBrowserProxyEndpoints(
        processEndpoints,
        mergeBrowserProxyEndpoints(
          collectBrowserProxyRouteEndpoints(routes, networks, useDnsAlias, processEndpoints),
          mergeBrowserProxyEndpoints(
            collectBrowserProxyComposeEndpoints(registrySnapshot.composeAttachments, networks, useDnsAlias),
            collectHostLocalGatewayRedirectEndpoints(hostLocalGatewayRedirects),
          ),
        ),
      ),
    );
    const endpoints = this.hasAuthoritativeDaemonRoutingState() ? observedEndpoints : mergeBrowserProxyEndpoints(
      observedEndpoints, this.browserNetworkProxy.getDesiredEndpoints(),
    );
    const generatedTargets = buildBrowserProxyRouteTargetIndex(
      routes,
      snapshot?.processes ?? [],
    );
    this.browserProxyGeneratedRouteTargetByEndpointId = this.hasAuthoritativeDaemonRoutingState()
      ? generatedTargets
      : new Map([...this.browserProxyGeneratedRouteTargetByEndpointId, ...generatedTargets]);
    this.browserProxyComposeTargetByEndpointId = buildBrowserProxyComposeTargetIndex(registrySnapshot.composeAttachments);
    // The native L4 forwarder must not bind coordinates the sniffing browser
    // proxy already owns, so browser endpoints are excluded from its exposures.
    const hostGatewayExposures = collectHostGatewayExposures(
      routes,
      networks,
      endpoints,
      registrySnapshot.composeAttachments,
    );
    // Redirect targets live on hidden per-network aliases; recreate them
    // (best-effort, e.g. after a reboot) before their listeners try to bind.
    if (hostLocalGatewayRedirects.length > 0) {
      await ensureBrowserDnsLoopbackAliasesReady(
        hostLocalGatewayRedirects.map((redirect) => ({ address: redirect.targetAddress })),
      ).catch(() => undefined);
    }
    if (!this.retainsBrowserNetworkProxyOwnership(ownershipGeneration)) {
      await this.demoteBrowserNetworkProxyOwner();
      return;
    }

    const preparedAtMs = startedAtMs === undefined ? undefined : Date.now();
    await this.releaseHostGatewayPortsForBrowserEndpoints(endpoints).catch(() => undefined);
    if (!this.retainsBrowserNetworkProxyOwnership(ownershipGeneration)) {
      await this.demoteBrowserNetworkProxyOwner();
      return;
    }

    await this.browserNetworkProxy.sync(endpoints, {
      preserveExisting: !this.hasAuthoritativeDaemonRoutingState(),
    }).catch(() => undefined);
    if (!this.retainsBrowserNetworkProxyOwnership(ownershipGeneration)) {
      await this.demoteBrowserNetworkProxyOwner();
      return;
    }

    // Workers consume the elected owner's concrete port instead of attempting
    // a local bind when their DNS responder has not been started.
    publishBrowserNetworkProxyOwnerEndpoints(this.browserNetworkProxy, endpoints);
    if (startedAtMs !== undefined && preparedAtMs !== undefined) {
      const activeCount = endpoints.filter((endpoint) => this.browserNetworkProxy.has(endpoint.id)).length;
      devLog("ts-browser-proxy", `sync routes=${routes.length} desired=${endpoints.length} active=${activeCount} prepareMs=${preparedAtMs - startedAtMs} bindMs=${Date.now() - preparedAtMs}`);
    }
    if (this.hasAuthoritativeDaemonRoutingState()) {
      await this.syncHostGatewayProxies(hostGatewayExposures).catch(() => undefined);
    }
    if (!this.retainsBrowserNetworkProxyOwnership(ownershipGeneration)) {
      await this.demoteBrowserNetworkProxyOwner();
      return;
    }

    // Keep privileged reconciliation inside the outer coalescer. Explicit
    // state changes that arrive while macOS authorization is open are queued
    // and replayed against the latest snapshot after the prompt completes.
    if (this.hasAuthoritativeDaemonRoutingState()) {
      await this.syncHostLocalGatewayRedirects(hostLocalGatewayRedirects, options);
    }
    if (!this.retainsBrowserNetworkProxyOwnership(ownershipGeneration)) {
      await this.demoteBrowserNetworkProxyOwner();
    }
  }

  /**
   * Browser endpoints own HTTP(S) alias ports. Older versions could leave a raw
   * native host-gateway helper on the same loopback IP and port, so reclaim that
   * concrete listener before the HTTPS browser proxy attempts to bind.
   */
  private async releaseHostGatewayPortsForBrowserEndpoints(
    endpoints: readonly BrowserNetworkProxyEndpoint[],
  ): Promise<void> {
    const nativeEndpointsToReclaim = new Map<string, { hostAddress: string; hostPort: number }>();

    for (const endpoint of endpoints) {
      /*
       * Only alias browser endpoints displace the raw host gateway for their
       * network/port. Exposure and redirect endpoints bind other coordinates
       * (localhost, hidden redirect alias), so the alias gateway stays open.
       */
      if (endpoint.id === browserNetworkProxyEndpointId(endpoint.networkId, endpoint.logicalPort)) {
        const hostGatewayId = hostGatewayExposureId(endpoint.networkId, endpoint.logicalPort);
        if (this.hostGatewayExposureIds.delete(hostGatewayId)) {
          await this.hostGatewayProxy.close(hostGatewayId).catch(() => undefined);
        }
      }

      /*
       * Reclaiming only matters before this coordinate binds; once the sniffing
       * listener owns the endpoint no orphaned helper can occupy it. Skipping
       * open endpoints keeps the steady-state sync free of process-table scans,
       * which used to block the extension host event loop for seconds.
       */
      if (this.browserNetworkProxy.has(endpoint.id)) {
        continue;
      }

      for (const listenPort of endpoint.listenPorts) {
        const nativeEndpointKey = `${endpoint.listenHost}:${listenPort}`;
        if (!nativeEndpointsToReclaim.has(nativeEndpointKey)) {
          nativeEndpointsToReclaim.set(nativeEndpointKey, {
            hostAddress: endpoint.listenHost,
            hostPort: listenPort,
          });
        }
      }
    }

    if (nativeEndpointsToReclaim.size > 0) {
      await this.hostGatewayProxy.reclaimNativeEndpoints([...nativeEndpointsToReclaim.values()]).catch(() => undefined);
    }
  }

  /** Keeps DNS-alias TCP gateways open for non-HTTP network ports. */
  private async syncHostGatewayProxies(exposures: readonly HostPortExposure[]): Promise<void> {
    const desiredIds = new Set(exposures.map((exposure) => exposure.id));

    for (const exposureId of [...this.hostGatewayExposureIds]) {
      if (!desiredIds.has(exposureId)) {
        this.hostGatewayExposureIds.delete(exposureId);
        await this.hostGatewayProxy.close(exposureId).catch(() => undefined);
      }
    }

    for (const exposure of exposures) {
      if (this.hostGatewayExposureIds.has(exposure.id)) {
        continue;
      }

      await this.hostGatewayProxy.open(exposure).then(
        () => this.hostGatewayExposureIds.add(exposure.id),
        () => undefined,
      );
    }
  }

  /**
   * Installs macOS packet redirects for hookless host clients. This never binds
   * 127.0.0.1:port; it only rewrites outbound loopback connect packets to the
   * already-open invisible network gateway, so server listen calls stay free.
   */
  private async syncHostLocalGatewayRedirects(
    redirects: readonly HostLocalGatewayRedirect[],
    options: BrowserNetworkProxySyncOptions = {},
  ): Promise<void> {
    if (process.platform !== "darwin") {
      return;
    }

    if (this.hostLocalGatewayRedirectInstallInFlight !== undefined) {
      return this.hostLocalGatewayRedirectInstallInFlight;
    }

    const signature = hostLocalGatewayRedirectSignature(redirects);
    if (isHostLocalGatewayRedirectAnchorCurrent(redirects)) {
      this.hostLocalGatewayRedirectInstallSignature = undefined;
      return;
    }

    // Attachment repair and daemon restarts may change the desired rules in
    // background. Only the explicit command path may open authorization UI;
    // this also lets an explicit empty selection remove stale rules immediately.
    if (options.allowAdministratorPrompt !== true) {
      return;
    }

    if (this.hostLocalGatewayRedirectInstallSignature === signature) {
      return;
    }

    this.hostLocalGatewayRedirectInstallSignature = signature;

    this.hostLocalGatewayRedirectInstallInFlight = runShellScriptWithAdministratorPrivileges(
      buildHostLocalGatewayRedirectSetupScript(redirects),
      "Port Manager needs administrator privileges to configure macOS packet-filter redirects for logical-network host access. This lets host processes reach the selected network without occupying the original localhost port.",
    )
      .catch(() => {
        // A cancelled prompt is not an installed state. Background callers are
        // still gated, while a later explicit action may retry the same rules.
        if (this.hostLocalGatewayRedirectInstallSignature === signature) {
          this.hostLocalGatewayRedirectInstallSignature = undefined;
        }
      })
      .finally(() => {
        this.hostLocalGatewayRedirectInstallInFlight = undefined;
      });

    await this.hostLocalGatewayRedirectInstallInFlight;
  }

  /** Wrapper-launched dev servers can register as `node`; inspect argv before classifying browser routes. */
  private async readBrowserProxyProcessCommandTexts(
    processes: readonly ManagedProcess[],
  ): Promise<ReadonlyMap<number, string>> {
    const nowMs = Date.now();
    const candidates = processes.filter(
      (process): process is ManagedProcess & { readonly pid: number; readonly networkId: string; readonly url: string } =>
        process.pid !== undefined &&
        process.status === "running" &&
        process.networkId !== undefined &&
        process.url !== undefined &&
        // These rows use route/Compose endpoints and isBrowserProxyProcess
        // rejects them regardless of argv, so a process lookup cannot help.
        process.source !== "detected" &&
        process.source !== "compose" &&
        process.source !== "allocated" &&
        !isPublicWebEntrypointProcess(process),
    );
    const candidatesByPid = new Map(candidates.map((process) => [process.pid, process]));
    const candidatePids = new Set(candidatesByPid.keys());
    this.pruneBrowserProxyProcessCommandTextCache(candidatePids, nowMs);

    const entries = await Promise.all(
      [...candidatesByPid.values()].map(async (process) => {
        const identity = JSON.stringify([process.id, process.startedAt, process.networkId]);
        const cached = this.browserProxyProcessCommandTextCache.get(process.pid);
        if (cached !== undefined && cached.identity === identity && cached.expiresAtMs > nowMs) {
          return cached.commandText === undefined ? undefined : ([process.pid, cached.commandText] as const);
        }

        let lookup = this.browserProxyProcessCommandTextInFlight.get(process.pid);
        if (lookup?.identity !== identity) {
          const promise = this.processEnvironmentProvider.readProcessCommand(process.pid).catch(() => undefined)
            .then((command) => {
              if (this.browserProxyProcessCommandTextInFlight.get(process.pid)?.promise === promise) {
                this.browserProxyProcessCommandTextCache.set(process.pid, {
                  identity, commandText: command,
                  expiresAtMs: Date.now() +
                    (command === undefined ? BROWSER_PROXY_COMMAND_TEXT_MISS_CACHE_TTL_MS : BROWSER_PROXY_COMMAND_TEXT_CACHE_TTL_MS),
                });
              }
              return command;
            }).finally(() => {
              if (this.browserProxyProcessCommandTextInFlight.get(process.pid)?.promise === promise) {
                this.browserProxyProcessCommandTextInFlight.delete(process.pid);
              }
            });
          lookup = { identity, promise };
          this.browserProxyProcessCommandTextInFlight.set(process.pid, lookup);
        }
        const command = await lookup.promise;
        return command === undefined ? undefined : ([process.pid, command] as const);
      }),
    );

    return new Map(entries.filter((entry): entry is readonly [number, string] => entry !== undefined));
  }

  /** Drops command-cache rows for disappeared processes and expired burst windows. */
  private pruneBrowserProxyProcessCommandTextCache(candidatePids: ReadonlySet<number>, nowMs: number): void {
    for (const pid of this.browserProxyProcessCommandTextInFlight.keys()) {
      if (!candidatePids.has(pid)) this.browserProxyProcessCommandTextInFlight.delete(pid);
    }
    for (const [pid, entry] of this.browserProxyProcessCommandTextCache) {
      if (!candidatePids.has(pid) || entry.expiresAtMs <= nowMs) {
        this.browserProxyProcessCommandTextCache.delete(pid);
      }
    }
  }

  /**
   * Reads daemon-published route shards as a fallback signal for browser DNS
   * proxies. The daemon socket snapshot is preferred, but under high load it
   * can lag behind the native route files that already describe live listeners.
   */
  private async readGeneratedRouteTableRoutesForNetworks(
    networks: readonly LogicalNetwork[],
  ): Promise<readonly LogicalPortRoute[]> {
    const baseRouteTablePath = getDefaultRouteTablePath();
    const tablePaths = networks.map((network) => getRouteTablePathForNetwork(network.id, baseRouteTablePath));
    this.browserProxyRouteTableWatcher.setPaths(tablePaths);
    return readGeneratedRouteTableRoutes(
      tablePaths,
      { expirationGraceMs: routeTableRefreshMarginMs(ROUTE_TABLE_TTL_MS) },
    );
  }

  /**
   * Resolves the caller's network from process-tree labels first.
   * Environment variables from the native hook remain as a compatibility
   * fallback for clients whose ancestry has already detached from a terminal.
   */
  private async findClientNetworkForRouter(
    pid: number,
    processRows: readonly ProcessTableRow[],
  ): Promise<string | undefined> {
    const processTreeNetworkId = this.findAttachedNetworkForPid(pid, processRows);
    if (processTreeNetworkId !== undefined) {
      return processTreeNetworkId;
    }

    const environmentNetworkId = await this.processEnvironmentProvider.readRoutingNetworkId(pid).catch(() => undefined);

    return environmentNetworkId;
  }

  /** Finds a route that belongs to the caller's terminal-bound logical network. */
  private async findNetworkRouteForRouter(
    networkId: string,
    logicalPort: number,
    processRows: readonly ProcessTableRow[],
  ): Promise<LogicalPortRoute | undefined> {
    if (this.processService === undefined) {
      return undefined;
    }

    const snapshot = this.processService.getSnapshot();
    const candidates = snapshot.routes.filter(
      (route) =>
        route.logicalPort === logicalPort &&
        isLiveListenRoute(route),
    );
    const exactRoute = candidates.find((route) => route.networkId === networkId);

    if (exactRoute !== undefined) {
      return exactRoute;
    }

    for (const route of candidates) {
      const process = route.processId === undefined ? undefined : snapshot.processes.find((item) => item.id === route.processId);
      const routeNetworkId =
        route.networkId ?? process?.networkId ?? (process === undefined ? undefined : this.findAttachedNetworkForPid(process.pid, processRows));

      if (routeNetworkId === networkId) {
        return route;
      }
    }

    return undefined;
  }

  /**
   * Allows host-side tooling to reach explicit unscoped host routes without
   * letting scoped network routes occupy host localhost ports.
   */
  /** Maps an arbitrary process PID back to the network label attached to its process tree. */
  private findAttachedNetworkForPid(pid: number, processRows: readonly ProcessTableRow[]): string | undefined {
    return resolveProcessTreeNetworkLabel(this.registry.getSnapshot().attachments, processRows, pid)?.networkId;
  }

  /** Rebuilds runtime descriptors, probing container CLIs only in the control-plane owner. */
  private async refreshRuntimeDescriptors(
    options: { readonly includeContainerRuntime?: boolean } = { includeContainerRuntime: true },
  ): Promise<void> {
    const nativeDescriptor = buildNativeHookRuntimeDescriptor(readPortManagerSettings());
    const containerDescriptor =
      options.includeContainerRuntime !== false
        ? await this.containerRuntime.detect(readContainerRuntimeSettings()).catch(() => undefined)
        : this.containerRuntime.getDescriptor();
    this.registry.setRuntimes([
      ...(nativeDescriptor === undefined ? [] : [nativeDescriptor]),
      ...(containerDescriptor === undefined ? [] : [containerDescriptor]),
      ...BASE_RUNTIMES,
    ]);
  }

  /** Looks up the latest route for one network-local logical target port. */
  private async findNetworkRoute(networkId: string, logicalPort: number): Promise<LogicalPortRoute | undefined> {
    const currentRoute = findMatchingRoute(this.processService?.getSnapshot().routes ?? [], networkId, logicalPort);
    if (currentRoute !== undefined || this.processService === undefined) {
      return currentRoute;
    }

    await this.processService.refresh().catch(() => undefined);
    return findMatchingRoute(this.processService.getSnapshot().routes, networkId, logicalPort);
  }

  /** Writes network-to-host bindings for native connect hooks in attached terminals. */
  private async writeHostAccessBindingsFile(): Promise<void> {
    const bindings = this.registry
      .getSnapshot()
      .hostAccessBindings.filter((binding) => binding.status === "active" && binding.protocol === "tcp");
    const filePath = getDefaultHostAccessBindingsPath();
    const previousDocument = await readHostAccessBindingsDocument(filePath);
    const updatedAt =
      previousDocument !== undefined && JSON.stringify(previousDocument.bindings) === JSON.stringify(bindings)
        ? previousDocument.updatedAt
        : new Date().toISOString();

    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await writeTextFileAtomically(
      filePath,
      JSON.stringify(
        {
          updatedAt,
          bindings,
        },
        null,
        2,
      ),
    );
  }

  /**
   * Writes clone compose project mappings consumed by attached terminal shell
   * wrappers. This is separate from port routes because `docker compose` chooses
   * the project before any application socket can be intercepted.
   */
  private async writeComposeProjectRoutingFile(
    options: ComposeProjectRoutingWriteOptions = {},
  ): Promise<void> {
    if (options.forceComposeOverrideRefresh === true) {
      this.composeProjectRoutingForceOverrideRefreshQueued = true;
      if (options.networkIds === undefined) {
        this.composeProjectRoutingForceOverrideRefreshAllQueued = true;
        this.composeProjectRoutingForceOverrideRefreshNetworkIds.clear();
      } else if (!this.composeProjectRoutingForceOverrideRefreshAllQueued) {
        for (const networkId of options.networkIds) {
          this.composeProjectRoutingForceOverrideRefreshNetworkIds.add(networkId);
        }
      }
    }
    if (this.composeProjectRoutingWriteInFlight !== undefined) {
      this.composeProjectRoutingWriteQueued = true;
      return this.composeProjectRoutingWriteInFlight;
    }

    this.composeProjectRoutingWriteInFlight = this.writeComposeProjectRoutingFileSerially().finally(() => {
      this.composeProjectRoutingWriteInFlight = undefined;
    });

    return this.composeProjectRoutingWriteInFlight;
  }

  /** Re-runs if a registry/process event arrived while compose routing files were being published. */
  private async writeComposeProjectRoutingFileSerially(): Promise<void> {
    do {
      const forceComposeOverrideRefresh = this.composeProjectRoutingForceOverrideRefreshQueued;
      const forceRefreshNetworkIds = this.composeProjectRoutingForceOverrideRefreshAllQueued
        ? undefined
        : [...this.composeProjectRoutingForceOverrideRefreshNetworkIds];
      this.composeProjectRoutingWriteQueued = false;
      this.composeProjectRoutingForceOverrideRefreshQueued = false;
      this.composeProjectRoutingForceOverrideRefreshAllQueued = false;
      this.composeProjectRoutingForceOverrideRefreshNetworkIds.clear();
      await this.writeComposeProjectRoutingFileExclusive({
        forceComposeOverrideRefresh,
        ...(forceComposeOverrideRefresh ? { networkIds: forceRefreshNetworkIds } : {}),
      });
    } while (this.composeProjectRoutingWriteQueued || this.composeProjectRoutingForceOverrideRefreshQueued);
  }

  /** Writes a complete compose routing TSV generation with atomic replaces. */
  private async writeComposeProjectRoutingFileExclusive(
    options: ComposeProjectRoutingWriteOptions = {},
  ): Promise<void> {
    const snapshot = this.registry.getSnapshot();
    const overrideAttachments = filterComposeAttachmentsByNetworkIds(snapshot.composeAttachments, options.networkIds);
    await this.reconcileComposeOverrideFiles(overrideAttachments, {
      force: options.forceComposeOverrideRefresh,
    });

    const rows = buildComposeProjectRoutingRows(this.registry.getSnapshot().composeAttachments);
    const aggregateRowsByNetworkId = new Map<string, ComposeProjectRoutingRow[]>();
    const rowsByScopedFileByNetworkId = new Map<string, Map<string, ComposeProjectRoutingRow[]>>();
    const networkIdsToWrite = new Set(snapshot.networks.map((network) => network.id));

    for (const row of rows) {
      networkIdsToWrite.add(row.networkId);
      const aggregateRows = aggregateRowsByNetworkId.get(row.networkId);
      if (aggregateRows === undefined) {
        aggregateRowsByNetworkId.set(row.networkId, [row]);
      } else {
        aggregateRows.push(row);
      }

      const scopedFilePath = this.getComposeProjectRoutingFilePath(row.networkId, composeProjectRoutingRowScope(row));
      let rowsByScopedFilePath = rowsByScopedFileByNetworkId.get(row.networkId);
      if (rowsByScopedFilePath === undefined) {
        rowsByScopedFilePath = new Map<string, ComposeProjectRoutingRow[]>();
        rowsByScopedFileByNetworkId.set(row.networkId, rowsByScopedFilePath);
      }

      const scopedRows = rowsByScopedFilePath.get(scopedFilePath);
      if (scopedRows === undefined) {
        rowsByScopedFilePath.set(scopedFilePath, [row]);
      } else {
        scopedRows.push(row);
      }
    }

    if (networkIdsToWrite.size === 0) {
      this.composeRoutingFreshnessPaths = [];
      await this.removeStaleComposeProjectRoutingFiles(undefined, new Set());
      return;
    }

    const freshnessPaths: string[] = [];
    for (const networkId of [...networkIdsToWrite].sort()) {
      await withSharedFileGenerationLock(this.getComposeProjectRoutingLockPath(networkId), async () => {
        const networkFilePath = this.getComposeProjectRoutingFilePath(networkId);
        const currentScopedPaths = new Set<string>([networkFilePath]);
        const aggregateRows = aggregateRowsByNetworkId.get(networkId) ?? [];
        const rowsByScopedFilePath = rowsByScopedFileByNetworkId.get(networkId) ?? new Map<string, ComposeProjectRoutingRow[]>();

        await fs.mkdir(path.dirname(networkFilePath), { recursive: true });
        // The per-network file is an aggregate compatibility fallback for
        // shells or shims that cannot discover the per-compose scoped TSVs.
        await writeTextFileAtomicallyOrTouch(networkFilePath, serializeComposeProjectRoutingRows(aggregateRows));

        for (const [scopedFilePath, scopedRows] of rowsByScopedFilePath) {
          currentScopedPaths.add(scopedFilePath);
          await writeTextFileAtomicallyOrTouch(scopedFilePath, serializeComposeProjectRoutingRows(scopedRows));
        }

        freshnessPaths.push(...currentScopedPaths);
        await this.removeStaleComposeProjectRoutingFiles(networkId, currentScopedPaths);
      });
    }

    // Shim-side mtime TTLs stay alive through the cheap freshness heartbeat
    // between full publishes, so only files from the latest generation count.
    this.composeRoutingFreshnessPaths = freshnessPaths;
  }

  /** Recreates or refreshes generated compose overrides before shell wrappers can route compose commands. */
  private async reconcileComposeOverrideFiles(
    attachments: readonly ComposeAttachment[] = this.registry.getSnapshot().composeAttachments,
    options: ComposeOverrideReconcileOptions = {},
  ): Promise<number> {
    let restoredCount = 0;

    for (const attachment of attachments) {
      const currentAttachment =
        this.registry.getSnapshot().composeAttachments.find((candidate) => candidate.id === attachment.id) ??
        attachment;
      const beforeOverrideFile = composeAttachmentOverrideFile(currentAttachment);
      const alreadyReadable =
        beforeOverrideFile === undefined ? true : await fileIsReadable(beforeOverrideFile);
      const reconciled = await this.reconcileComposeOverrideFileForAttachment(currentAttachment, options);
      const afterOverrideFile = composeAttachmentOverrideFile(reconciled);
      const nowReadable = afterOverrideFile === undefined ? true : await fileIsReadable(afterOverrideFile);

      if (
        options.force === true ||
        beforeOverrideFile !== afterOverrideFile ||
        (!alreadyReadable && nowReadable)
      ) {
        restoredCount++;
      }
    }

    return restoredCount;
  }

  /** Reconciles one compose override without letting one bad project abort global startup. */
  private async reconcileComposeOverrideFileForAttachment(
    attachment: ComposeAttachment,
    options: ComposeOverrideReconcileOptions = {},
  ): Promise<ComposeAttachment> {
    if (!isRestorableComposeAttachment(attachment)) {
      return attachment;
    }

    const mutation = attachment.mutation;
    if (mutation === undefined) {
      return this.reconcileMutationlessComposeOverrideFile(attachment, options);
    }

    /*
     * Forced regeneration needs the container daemon. While it is known to be
     * down and the existing override still covers routing, retrying would only
     * spawn doomed docker commands and flip the attachment into an error state
     * that tears down live gateways.
     */
    if (
      options.force === true &&
      Date.now() < this.dockerDaemonUnavailableUntilMs &&
      (await this.composeOverrideFileIsReadable(attachment))
    ) {
      return attachment;
    }

    try {
      await this.ensureComposeHiddenPublishHostsReady(mutation);
      /*
       * A service deleted from the compose files would stay in a readable
       * override forever, and Compose rejects the whole merged project for it.
       * Pruning first and forcing a rewrite keeps the persisted rows and the
       * YAML in step with the files the user actually has.
       */
      const prune = await this.composePublishMutator.pruneRemovedComposeServices(mutation);
      const removedServices = new Set(prune.removedServices);
      const currentMutation = prune.mutation;
      const overrideFile = await this.composePublishMutator.restoreHiddenPortsOverride(currentMutation, {
        ...options,
        force: options.force === true || removedServices.size > 0,
        recoverToStorageDirectory: true,
        preservePublishedHostPorts:
          options.preservePublishedHostPorts ?? this.shouldPreserveComposeHiddenPublishedHostPorts(),
      });
      const sourceComposeFiles = splitGeneratedComposeRoutingFiles(currentMutation.composeFiles).composeFiles;
      const nextMutation =
        overrideFile === currentMutation.overrideFile && sameStringList(sourceComposeFiles, currentMutation.composeFiles)
          ? currentMutation
          : { ...currentMutation, composeFiles: sourceComposeFiles, overrideFile };
      const nextAttachment = {
        ...attachment,
        composeFiles: nextMutation.composeFiles,
        ports: removedServices.size > 0 ? pruneComposePublishedPorts(attachment.ports, removedServices) : attachment.ports,
        mutation: nextMutation,
        status: "attached" as const,
        errorMessage: undefined,
      };

      if (nextMutation !== mutation || composeAttachmentRuntimeStateChanged(attachment, nextAttachment)) {
        const updatedAttachment = this.registry.updateComposeAttachment(nextAttachment);
        if (removedServices.size > 0) {
          devLog(
            "ts-compose",
            `pruned services removed from compose files project=${nextMutation.attachedProjectName} services=${[...removedServices].join(",")}`,
          );
          const removedPorts = attachment.ports.filter((port) => removedServices.has(port.serviceName));
          await this.removeComposeRouteProcesses(updatedAttachment, removedPorts).catch(() => undefined);
        }
        return updatedAttachment;
      }

      return attachment;
    } catch (error) {
      /*
       * A stopped Docker Desktop must not oscillate attachments between
       * attached and error on every refresh: the error teardown would close
       * every host gateway and flip packet-filter redirects, while the
       * next non-forced pass restores them again. With a readable override
       * the previous routing state remains correct, so keep it untouched
       * until the daemon returns.
       */
      if (isDockerDaemonUnavailableError(error)) {
        this.dockerDaemonUnavailableUntilMs = Date.now() + DOCKER_DAEMON_UNAVAILABLE_RETRY_BACKOFF_MS;
        if (await this.composeOverrideFileIsReadable(attachment)) {
          return attachment;
        }
      }

      const nextAttachment = this.registry.updateComposeAttachment({
        ...attachment,
        status: "error",
        errorMessage: `Generated Compose override recovery failed: ${formatError(error)}`,
      });
      await this.removeComposeRouteProcesses(nextAttachment, nextAttachment.ports).catch(() => undefined);
      return nextAttachment;
    }
  }

  /** True when the attachment's generated override file exists and is readable. */
  private async composeOverrideFileIsReadable(attachment: ComposeAttachment): Promise<boolean> {
    const overrideFile = composeAttachmentOverrideFile(attachment);
    return overrideFile !== undefined && fileIsReadable(overrideFile);
  }

  /** Mutationless clone rows cannot be regenerated, so missing overrides must not reach TSV routing. */
  private async reconcileMutationlessComposeOverrideFile(
    attachment: ComposeAttachment,
    options: ComposeOverrideReconcileOptions = {},
  ): Promise<ComposeAttachment> {
    const routingFiles = splitGeneratedComposeRoutingFiles(attachment.composeFiles);
    if (routingFiles.overrideFile === undefined) {
      return attachment;
    }

    if (await fileIsReadable(routingFiles.overrideFile)) {
      if (attachment.status !== "attached" && isComposeOverrideRecoveryError(attachment.errorMessage)) {
        return this.registry.updateComposeAttachment({
          ...attachment,
          status: "attached",
          errorMessage: undefined,
        });
      }

      return attachment;
    }

    const recoveryMutation = buildMutationlessComposeOverrideRecoveryState(attachment);
    if (recoveryMutation !== undefined) {
      try {
        await this.ensureComposeHiddenPublishHostsReady(recoveryMutation);
        const overrideFile = await this.composePublishMutator.restoreHiddenPortsOverride(recoveryMutation, {
          force: true,
          recoverToStorageDirectory: true,
          preservePublishedHostPorts:
            options.preservePublishedHostPorts ?? this.shouldPreserveComposeHiddenPublishedHostPorts(),
        });
        const nextMutation = {
          ...recoveryMutation,
          overrideFile,
        };
        return this.registry.updateComposeAttachment({
          ...attachment,
          runtime: nextMutation.runtime,
          composeFiles: nextMutation.composeFiles,
          mutation: nextMutation,
          status: "attached",
          errorMessage: undefined,
        });
      } catch (error) {
        const nextAttachment = this.registry.updateComposeAttachment({
          ...attachment,
          status: "error",
          errorMessage: `Generated Compose override recovery failed: ${formatError(error)}`,
        });
        await this.removeComposeRouteProcesses(nextAttachment, nextAttachment.ports).catch(() => undefined);
        return nextAttachment;
      }
    }

    const nextAttachment = this.registry.updateComposeAttachment({
      ...attachment,
      status: "error",
      errorMessage: `Generated Compose override is missing or unreadable: ${routingFiles.overrideFile}`,
    });
    await this.removeComposeRouteProcesses(nextAttachment, nextAttachment.ports).catch(() => undefined);
    return nextAttachment;
  }

  /** Stable path read by shell wrappers installed into network-attached terminals. */
  private getComposeProjectRoutingFilePath(networkId?: string, composeScope?: string): string {
    if (networkId === undefined || networkId.trim().length === 0) {
      return path.join(this.context.globalStorageUri.fsPath, COMPOSE_PROJECT_ROUTING_FILE_NAME);
    }

    const networkScope = sanitizeRouteFileScope(networkId);
    const suffix =
      composeScope === undefined
        ? ".tsv"
        : `${COMPOSE_PROJECT_ROUTING_COMPOSE_SEPARATOR}${sanitizeRouteFileScope(composeScope)}.tsv`;

    return path.join(
      this.context.globalStorageUri.fsPath,
      `${COMPOSE_PROJECT_ROUTING_FILE_PREFIX}${networkScope}${suffix}`,
    );
  }

  /** Returns compose-owned logical ports for native hooks that must wait for authoritative route rows. */
  private getComposeLogicalPortsForNetwork(networkId: string): readonly number[] {
    const ports = new Set<number>();

    for (const attachment of this.registry.getSnapshot().composeAttachments) {
      if (attachment.networkId !== networkId || !isRestorableComposeAttachment(attachment)) {
        continue;
      }

      for (const port of attachment.ports) {
        if (isTcpPort(port.logicalPort)) {
          ports.add(port.logicalPort);
        }
      }
    }

    return [...ports].sort((left, right) => left - right);
  }

  /**
   * Union of compose service logical ports across every network with a
   * restorable compose attachment. The logical port gateway claims these on
   * localhost so hookless/host clients reach their network's container; which
   * network a claimed port routes to is decided per-client by attribution.
   */
  private collectAllComposeLogicalPorts(): readonly number[] {
    const ports = new Set<number>();

    for (const attachment of this.registry.getSnapshot().composeAttachments) {
      if (!isRestorableComposeAttachment(attachment)) {
        continue;
      }

      for (const port of attachment.ports) {
        if (isTcpPort(port.logicalPort)) {
          ports.add(port.logicalPort);
        }
      }
    }

    return [...ports].sort((left, right) => left - right);
  }

  /** True when a logical port is served by a compose attachment on the given network. */
  private isComposeLogicalPortForNetwork(networkId: string, logicalPort: number): boolean {
    return this.getComposeLogicalPortsForNetwork(networkId).includes(logicalPort);
  }

  /** Cross-window lock path for publishing one network-scoped compose routing generation. */
  private getComposeProjectRoutingLockPath(networkId: string): string {
    return `${this.getComposeProjectRoutingFilePath(networkId)}.lock`;
  }

  /** Removes scoped compose maps for deleted networks so stale terminals fail closed. */
  private async removeStaleComposeProjectRoutingFiles(
    networkId: string | undefined,
    currentScopedPaths: ReadonlySet<string>,
  ): Promise<void> {
    let entries: readonly Dirent[];
    const networkScope = networkId === undefined ? undefined : sanitizeRouteFileScope(networkId);
    const networkFileName = networkScope === undefined ? undefined : `${COMPOSE_PROJECT_ROUTING_FILE_PREFIX}${networkScope}.tsv`;
    const networkComposePrefix =
      networkScope === undefined
        ? undefined
        : `${COMPOSE_PROJECT_ROUTING_FILE_PREFIX}${networkScope}${COMPOSE_PROJECT_ROUTING_COMPOSE_SEPARATOR}`;

    try {
      entries = await fs.readdir(this.context.globalStorageUri.fsPath, { withFileTypes: true });
    } catch {
      return;
    }

    await Promise.all(
      entries
        .filter(
          (entry) =>
            entry.isFile() &&
            entry.name.startsWith(COMPOSE_PROJECT_ROUTING_FILE_PREFIX) &&
            entry.name.endsWith(".tsv") &&
            (networkScope === undefined ||
              entry.name === networkFileName ||
              entry.name.startsWith(networkComposePrefix ?? "")),
        )
        .map((entry) => path.join(this.context.globalStorageUri.fsPath, entry.name))
        .filter((filePath) => !currentScopedPaths.has(filePath))
        .map((filePath) => fs.rm(filePath, { force: true }).catch(() => undefined)),
    );
  }

  /** Collects only generated routing cache files that can be recreated from durable state. */
  private async collectRoutingFileCleanupPaths(): Promise<ReadonlySet<string>> {
    const filePaths = new Set<string>();

    for (const routeTablePath of [getDefaultRouteTablePath(), getLegacyDefaultRouteTablePath()]) {
      await this.collectMatchingFiles(path.dirname(routeTablePath), (entryName) =>
        isGeneratedRouteTableFile(entryName, routeTablePath),
      ).then((paths) => paths.forEach((filePath) => filePaths.add(filePath)));
    }

    await this.collectMatchingFiles(path.dirname(getDefaultHostAccessBindingsPath()), (entryName) =>
      isGeneratedHostAccessFile(entryName, getDefaultHostAccessBindingsPath()),
    ).then((paths) => paths.forEach((filePath) => filePaths.add(filePath)));

    await this.collectMatchingFiles(this.context.globalStorageUri.fsPath, (entryName) =>
      entryName === COMPOSE_PROJECT_ROUTING_FILE_NAME ||
      entryName === TERMINAL_NETWORK_SELECTION_FILE_NAME ||
      (entryName.startsWith(COMPOSE_PROJECT_ROUTING_FILE_PREFIX) && entryName.endsWith(".tsv")),
    ).then((paths) => paths.forEach((filePath) => filePaths.add(filePath)));

    return filePaths;
  }

  /**
   * Collects globalStorage children that can be removed without breaking live shells.
   *
   * Existing terminals keep hashed command paths and BASH_ENV/script paths from
   * the moment they were attached. Removing those hook assets makes the next
   * `yarn`/`docker` lookup fail before Port Manager can repair the environment,
   * so cleanup preserves them and refreshes their contents during rehydration.
   */
  private async collectGlobalStorageCleanupPaths(): Promise<ReadonlySet<string>> {
    const filePaths = new Set<string>();
    let entries: readonly Dirent[];

    try {
      entries = await fs.readdir(this.context.globalStorageUri.fsPath, { withFileTypes: true });
    } catch (error) {
      if (isNodeErrorWithCode(error, "ENOENT")) {
        return filePaths;
      }
      throw error;
    }

    for (const entry of entries) {
      if (isLiveTerminalHookStorageEntry(entry.name)) {
        continue;
      }

      filePaths.add(path.join(this.context.globalStorageUri.fsPath, entry.name));
    }

    return filePaths;
  }

  /** Collects generated routing files that are scoped to one logical network. */
  private async collectNetworkRoutingFileCleanupPaths(networkId: string): Promise<ReadonlySet<string>> {
    const filePaths = new Set<string>();
    const networkScope = sanitizeRouteFileScope(networkId);

    for (const routeTablePath of [getDefaultRouteTablePath(), getLegacyDefaultRouteTablePath()]) {
      const networkRouteTablePath = getRouteTablePathForNetwork(networkId, routeTablePath);
      const networkRouteTableName = path.basename(networkRouteTablePath);
      const networkRouteTableStem = path.basename(networkRouteTablePath, path.extname(networkRouteTablePath));
      const networkRouteTableExtension = path.extname(networkRouteTablePath) || ".json";

      await this.collectMatchingFiles(path.dirname(routeTablePath), (entryName) =>
        entryName === networkRouteTableName ||
        (entryName.startsWith(`${networkRouteTableStem}-`) && entryName.endsWith(networkRouteTableExtension)),
      ).then((paths) => paths.forEach((filePath) => filePaths.add(filePath)));
    }

    await this.collectMatchingFiles(this.context.globalStorageUri.fsPath, (entryName) =>
      entryName === `${COMPOSE_PROJECT_ROUTING_FILE_PREFIX}${networkScope}.tsv` ||
      (entryName.startsWith(`${COMPOSE_PROJECT_ROUTING_FILE_PREFIX}${networkScope}${COMPOSE_PROJECT_ROUTING_COMPOSE_SEPARATOR}`) &&
        entryName.endsWith(".tsv")) ||
      entryName === `portmanager-bash-env-${networkScope}.sh`,
    ).then((paths) => paths.forEach((filePath) => filePaths.add(filePath)));

    await this.collectMatchingFiles(this.getTerminalHookScriptDirectoryPath(), (entryName) =>
      entryName === `attach-${networkScope}.sh`,
    ).then((paths) => paths.forEach((filePath) => filePaths.add(filePath)));

    return filePaths;
  }

  /** Rewrites generated route files and reconciles daemon compose rows from live containers after cleanup. */
  private async rehydrateRoutingFiles(
    summary: FileCleanupSummary,
    attachments: readonly ComposeAttachment[],
    options: RoutingFileRehydrateOptions = {},
  ): Promise<RoutingFileCleanupSummary> {
    const attachmentIds = new Set(attachments.map((attachment) => attachment.id));
    this.ensureSharedNetworkStateFileMaterialized();

    /*
     * Replace a stale daemon before rebuilding its files. Rehydrating through
     * the old generation and restarting afterwards discards the just-recovered
     * in-memory routes, which is exactly the failure mode seen when VS Code
     * restarts while application servers keep listening.
     */
    if (options.daemonRoutingAlreadyRepaired === true) {
      /* Cleanup removed the freshly validated files, not daemon memory. Put
       * app routes back immediately without another listener scan. */
      await this.processService?.flushRouteTables();
    } else {
      await this.ensureCurrentProcessDaemon({ refreshAfterRestart: false });
      /*
       * App servers can outlive both VS Code and the daemon. Restore their
       * listener-derived route shards before any Docker/Compose probing so a
       * slow or unavailable container runtime cannot extend the outage.
       */
      await this.ensureDaemonRouteTablesMaterialized({ force: true });
    }

    /*
     * Stale-routing cleanup removes JSON/TSV control files, not project
     * overrides. Reuse readable YAML so Fix does not run docker compose config
     * once per attachment; only full global-storage recovery forces regeneration.
     */
    const restoredComposeOverrideCount = await this.reconcileComposeOverrideFiles(attachments, {
      force: options.forceComposeOverrideRefresh === true,
    });
    await this.writeHostAccessBindingsFile().catch(() => undefined);
    await this.reconcileComposeAttachmentPublishedPorts({
      force: true,
      skipProcessSnapshotRefresh: true,
    }).catch(() => undefined);
    if (!usesLoopbackAddressOnlyRouting(readPortManagerSettings())) {
      /* High-port Compose recovery may have just re-registered daemon rows.
       * Publish those mutations without repeating the listener scan above. */
      await this.processService?.flushRouteTables();
    }
    // Overrides were already reconciled above. Publishing without a force pass
    // avoids rerunning docker compose config for the same attachment.
    await this.writeComposeProjectRoutingFile().catch(() => undefined);
    await this.rehydrateBrowserDnsAndProxies().catch(() => undefined);
    await this.syncLogicalPortRouters();
    // Rebuild shell-facing files and future-terminal environment only after
    // daemon JSON and Compose TSV files are ready; live PTY input is untouched.
    await this.rehydrateTerminalHookFiles();
    const restoredComposeRouteCount = this.registry
      .getSnapshot()
      .composeAttachments.filter((attachment) => attachmentIds.has(attachment.id))
      .reduce((sum, attachment) => sum + attachment.ports.filter((port) => port.processId !== undefined).length, 0);

    return {
      removedFileCount: summary.removedFileCount,
      failedFileCount: summary.failedFileCount,
      restoredComposeOverrideCount,
      restoredComposeRouteCount,
    };
  }

  /**
   * Restores the files and PATH shims read directly by already-open shells.
   * This is intentionally separate from Compose route convergence because it
   * protects command lookup immediately after generated globalStorage is wiped.
   * Existing shells retain their environment and hook; do not feed a script to
   * their unknown foreground process during passive repair.
   */
  private async rehydrateTerminalHookFiles(): Promise<void> {
    await this.writeTerminalNetworkSelectionFile();
    await this.refreshVscodeWindowTerminalEnvironment({ interactive: false });
  }

  /**
   * Restores browser-facing DNS/proxy state after generated state is rebuilt.
   *
   * Resolver files live outside globalStorage, but browser proxy listeners are
   * in-memory data plane state and the daemon may have just been replaced.
   * Force one fresh record push so browser aliases recover with the same
   * command that rebuilds route tables and terminal shims.
   */
  private async rehydrateBrowserDnsAndProxies(): Promise<void> {
    await this.flushBrowserDnsDaemonSync().catch(() => undefined);
    this.maybeOfferBrowserDnsResolverInstall();
    await this.syncBrowserNetworkProxies().catch(() => undefined);
  }

  /** Lists generated files in one directory without letting cleanup fail on missing folders. */
  private async collectMatchingFiles(
    directoryPath: string,
    matches: (entryName: string) => boolean,
  ): Promise<readonly string[]> {
    let entries: readonly Dirent[];

    try {
      entries = await fs.readdir(directoryPath, { withFileTypes: true });
    } catch {
      return [];
    }

    return entries
      .filter((entry) => entry.isFile() && matches(entry.name))
      .map((entry) => path.join(directoryPath, entry.name));
  }

  /**
   * Reconciles marker files written by manually pasted routing scripts with
   * the normal attachment registry. Custom terminal UIs can run the same shell
   * script without exposing a VS Code Terminal object, so tty/pid markers are
   * the generic handoff from shell state back to the extension UI.
   */
  private async syncManualTerminalAttachmentMarkers(processRows: readonly ProcessTableRow[]): Promise<void> {
    const markers = await this.readManualTerminalAttachmentMarkers();
    const snapshot = this.registry.getSnapshot();
    const terminalWindows = snapshot.terminalWindows;
    const liveProcessIds = new Set(processRows.map((row) => row.pid));
    const existingManualAttachments = snapshot.attachments.filter((attachment) =>
      attachment.id.startsWith(MANUAL_TERMINAL_ATTACHMENT_ID_PREFIX),
    );
    const nextAttachmentCandidates: TerminalAttachmentMarkerCandidate[] = [];
    const staleMarkerPaths: string[] = [];

    for (const marker of markers) {
      const network = this.registry.getNetwork(marker.networkId);
      const terminalWindow = findTerminalWindowForMarker(marker, terminalWindows);

      if (network === undefined) {
        staleMarkerPaths.push(marker.filePath);
        continue;
      }

      if (terminalWindow === undefined) {
        if (marker.pid !== undefined && !liveProcessIds.has(marker.pid)) {
          staleMarkerPaths.push(marker.filePath);
        }
        continue;
      }

      const existingNonManualAttachment = snapshot.attachments.find(
        (attachment) =>
          !attachment.id.startsWith(MANUAL_TERMINAL_ATTACHMENT_ID_PREFIX) &&
          (attachment.terminalWindowId === terminalWindow.id || attachment.rootPid === terminalWindow.rootPid),
      );

      if (existingNonManualAttachment !== undefined) {
        continue;
      }

      nextAttachmentCandidates.push({
        attachment: {
          id: createManualTerminalAttachmentId(marker.networkId, terminalWindow.id, marker.terminalSessionId),
          networkId: network.id,
          ...(marker.terminalSessionId !== undefined ? { terminalSessionId: marker.terminalSessionId } : {}),
          rootPid: terminalWindow.rootPid,
          processGroupId: terminalWindow.processGroupId ?? marker.processGroupId,
          terminalWindowId: terminalWindow.id,
          terminalTitle: terminalWindow.title,
          mode: "isolated",
          status: "attached",
          attachedAt: marker.attachedAt,
        },
        markerPath: marker.filePath,
      });
    }

    const selectedAttachmentCandidates = selectLatestTerminalAttachmentMarkerCandidates(nextAttachmentCandidates);
    const selectedMarkerPaths = new Set(selectedAttachmentCandidates.map((candidate) => candidate.markerPath));
    staleMarkerPaths.push(
      ...nextAttachmentCandidates
        .filter((candidate) => !selectedMarkerPaths.has(candidate.markerPath))
        .map((candidate) => candidate.markerPath),
    );

    for (const attachment of existingManualAttachments) {
      this.registry.removeAttachment(attachment.id);
    }

    for (const candidate of selectedAttachmentCandidates) {
      this.registry.addAttachment(candidate.attachment);
    }

    for (const markerPath of staleMarkerPaths) {
      await fs.rm(markerPath, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Recreates marker files for persisted manual attachments after generated
   * storage cleanup. Marker sync removes manual rows when no marker exists, so a
   * live terminal window must be re-seeded before the normal sync pass runs.
   */
  private async restoreMissingManualTerminalAttachmentMarkers(
    processRows: readonly ProcessTableRow[],
  ): Promise<number> {
    const snapshot = this.registry.getSnapshot();
    const manualAttachments = snapshot.attachments.filter(
      (attachment) =>
        attachment.status === "attached" &&
        attachment.terminalWindowId !== undefined &&
        attachment.id.startsWith(MANUAL_TERMINAL_ATTACHMENT_ID_PREFIX),
    );

    if (manualAttachments.length === 0) {
      return 0;
    }

    const markers = await this.readManualTerminalAttachmentMarkers();
    const terminalWindowsById = new Map(snapshot.terminalWindows.map((terminalWindow) => [terminalWindow.id, terminalWindow]));
    const terminalRowsByPid = new Map(processRows.map((row) => [row.pid, row]));
    let restoredCount = 0;

    for (const attachment of manualAttachments) {
      const terminalWindowId = attachment.terminalWindowId;
      const network = this.registry.getNetwork(attachment.networkId);
      const terminalWindow = terminalWindowId === undefined ? undefined : terminalWindowsById.get(terminalWindowId);

      if (network === undefined || terminalWindow === undefined) {
        continue;
      }

      if (markers.some((marker) => marker.networkId === network.id && isTerminalWindowMarkerMatch(marker, terminalWindow))) {
        continue;
      }

      await this.writeManualTerminalAttachmentMarker(attachment, terminalWindow, terminalRowsByPid);
      restoredCount++;
    }

    return restoredCount;
  }

  /** Writes the shell marker format used by copied routing scripts from persisted attachment state. */
  private async writeManualTerminalAttachmentMarker(
    attachment: TerminalAttachment,
    terminalWindow: TerminalWindow,
    terminalRowsByPid: ReadonlyMap<number, ProcessTableRow>,
  ): Promise<void> {
    const terminalId = normalizeProcessTerminalId(terminalWindow.terminalId) ?? "";
    const processGroupId =
      terminalWindow.processGroupId ?? terminalRowsByPid.get(terminalWindow.rootPid)?.processGroupId;
    const markerKey = sanitizeTerminalAttachmentMarkerKey(
      attachment.terminalSessionId ?? (terminalId.length > 0 ? terminalId : `pid-${terminalWindow.rootPid}`),
    );
    const markerPath = path.join(this.getTerminalAttachmentMarkerDirectoryPath(), `${markerKey}.tsv`);
    const markerRow = [
      attachment.networkId,
      terminalId,
      String(terminalWindow.rootPid),
      processGroupId === undefined ? "" : String(processGroupId),
      attachment.attachedAt,
      attachment.terminalSessionId ?? "",
    ].join("\t");

    await fs.mkdir(path.dirname(markerPath), { recursive: true });
    await writeTextFileAtomically(markerPath, `${markerRow}\n`);
  }

  /** Removes process-only attachments after their owner PID exits. */
  private syncProcessAttachmentLiveness(processRows: readonly ProcessTableRow[]): void {
    const liveProcessIds = new Set(processRows.map((row) => row.pid));

    for (const attachment of this.registry.getSnapshot().attachments) {
      if (
        (attachment.id.startsWith(PROCESS_TERMINAL_ATTACHMENT_ID_PREFIX) ||
          attachment.id.startsWith(VSCODE_WINDOW_PROCESS_ATTACHMENT_ID_PREFIX)) &&
        !liveProcessIds.has(attachment.rootPid)
      ) {
        this.registry.removeAttachment(attachment.id);
      }
    }
  }

  /** Reads all manually pasted terminal attachment markers from global storage. */
  private async readManualTerminalAttachmentMarkers(): Promise<readonly TerminalAttachmentMarker[]> {
    const markerDirectory = this.getTerminalAttachmentMarkerDirectoryPath();
    let entries: readonly Dirent[];

    try {
      entries = await fs.readdir(markerDirectory, { withFileTypes: true });
    } catch (error) {
      if (isNodeErrorWithCode(error, "ENOENT")) {
        return [];
      }
      throw error;
    }

    const markers: TerminalAttachmentMarker[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".tsv")) {
        continue;
      }

      const filePath = path.join(markerDirectory, entry.name);
      const contents = await fs.readFile(filePath, "utf8").catch(() => undefined);
      const marker = contents === undefined ? undefined : parseTerminalAttachmentMarker(contents, filePath);

      if (marker !== undefined) {
        markers.push(marker);
      }
    }

    return markers;
  }

  /** Reads one marker file when a filesystem event identifies the changed file. */
  private async readManualTerminalAttachmentMarker(filePath: string): Promise<TerminalAttachmentMarker | undefined> {
    const contents = await fs.readFile(filePath, "utf8").catch(() => undefined);
    return contents === undefined ? undefined : parseTerminalAttachmentMarker(contents, filePath);
  }

  /** Removes marker files that belong to one visible terminal window. */
  private async removeManualTerminalAttachmentMarkersForTerminalWindow(
    terminalWindow: TerminalWindow,
  ): Promise<void> {
    const markers = await this.readManualTerminalAttachmentMarkers();

    await Promise.all(
      markers
        .filter((marker) => isTerminalWindowMarkerMatch(marker, terminalWindow))
        .map((marker) => fs.rm(marker.filePath, { force: true }).catch(() => undefined)),
    );
  }

  /** Removes marker files scoped to one network and reports cleanup failures. */
  private async clearManualTerminalAttachmentMarkersForNetwork(networkId: string): Promise<FileCleanupSummary> {
    const markers = await this.readManualTerminalAttachmentMarkers();
    return removeRoutingFilePaths(
      new Set(markers.filter((marker) => marker.networkId === networkId).map((marker) => marker.filePath)),
    );
  }

  /** Removes marker files scoped to a network being deleted. */
  private async removeManualTerminalAttachmentMarkersForNetwork(networkId: string): Promise<void> {
    await this.clearManualTerminalAttachmentMarkersForNetwork(networkId);
  }

  /** Clears every manual marker when the user asks for a global terminal reset. */
  private async clearManualTerminalAttachmentMarkers(): Promise<void> {
    await fs.rm(this.getTerminalAttachmentMarkerDirectoryPath(), { recursive: true, force: true });
  }

  /** Counts raw marker files so repair can report how many stale rows disappeared. */
  private async countManualTerminalAttachmentMarkerFiles(): Promise<number> {
    const markerDirectory = this.getTerminalAttachmentMarkerDirectoryPath();

    try {
      const entries = await fs.readdir(markerDirectory, { withFileTypes: true });
      return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".tsv")).length;
    } catch {
      return 0;
    }
  }

  /** Directory shared between copied shell snippets and extension-side refresh. */
  private getTerminalAttachmentMarkerDirectoryPath(): string {
    return path.join(this.context.globalStorageUri.fsPath, TERMINAL_ATTACHMENT_MARKER_DIRECTORY_NAME);
  }

  /** Directory for generated shell bodies sourced by the one-line terminal injection command. */
  private getTerminalHookScriptDirectoryPath(): string {
    return path.join(this.context.globalStorageUri.fsPath, TERMINAL_HOOK_SCRIPT_DIRECTORY_NAME);
  }

  /** Stable TSV path read by the external `pm` shell function. */
  private getTerminalNetworkSelectionFilePath(): string {
    return path.join(this.context.globalStorageUri.fsPath, TERMINAL_NETWORK_SELECTION_FILE_NAME);
  }

  /**
   * Writes a generated terminal script body and returns the stable path to source.
   * Terminal input must stay short because some PTY paste paths truncate very long
   * one-line snippets, while the sourced file can keep the readable full bootstrap.
   */
  private writeTerminalHookScript(fileName: string, contents: string): string {
    const directoryPath = this.getTerminalHookScriptDirectoryPath();
    const scriptPath = path.join(directoryPath, fileName);
    const nextContents = `${contents.trimEnd()}\n`;

    syncFs.mkdirSync(directoryPath, { recursive: true });
    if (syncTextFileAlreadyMatches(scriptPath, nextContents)) {
      ensureExecutableScriptMode(scriptPath);
      return scriptPath;
    }

    syncFs.writeFileSync(scriptPath, nextContents, { encoding: "utf8", mode: 0o700 });
    ensureExecutableScriptMode(scriptPath);
    return scriptPath;
  }

  /** Names helper scripts by their body so multi-window settings cannot overwrite live shell paths. */
  private buildTerminalHookScriptFileName(kind: "attach" | "detach", scope: string, contents: string): string {
    const hash = createHash("sha1").update(contents).digest("hex").slice(0, 12);
    return `${kind}-${sanitizeRouteFileScope(scope)}-${hash}.sh`;
  }

  /**
   * Writes the network picker file consumed by the external `pm` shell function.
   *
   * A shell function is required because selecting a network mutates the current
   * shell environment. Each row points at the same attach script used by UI
   * injection, keeping external terminals on the full native-hook path.
   */
  private async writeTerminalNetworkSelectionFile(): Promise<void> {
    if (this.terminalNetworkSelectionWriteInFlight !== undefined) {
      this.terminalNetworkSelectionWriteQueued = true;
      return this.terminalNetworkSelectionWriteInFlight;
    }

    this.terminalNetworkSelectionWriteInFlight = this.writeTerminalNetworkSelectionFileSerially().finally(() => {
      this.terminalNetworkSelectionWriteInFlight = undefined;
    });

    return this.terminalNetworkSelectionWriteInFlight;
  }

  /** Re-runs if another registry/process event arrived while the previous TSV was being written. */
  private async writeTerminalNetworkSelectionFileSerially(): Promise<void> {
    do {
      this.terminalNetworkSelectionWriteQueued = false;
      await this.writeTerminalNetworkSelectionFileExclusive();
    } while (this.terminalNetworkSelectionWriteQueued);
  }

  /** Writes the latest terminal network picker rows with an atomic replace. */
  private async writeTerminalNetworkSelectionFileExclusive(): Promise<void> {
    const settings = readPortManagerSettings();
    const snapshot = this.registry.getSnapshot();
    const rows = snapshot.networks.map((network) => {
      const scriptBody = this.buildTerminalRoutingScriptBody(network.id, network.name, settings);
      const scriptPath = this.writeTerminalHookScript(
        this.buildTerminalHookScriptFileName("attach", network.id, scriptBody),
        scriptBody,
      );
      const serviceSummary = buildTerminalNetworkServiceSummary(network.id, snapshot);

      return serializeTerminalNetworkSelectionRow(network.id, network.name, scriptPath, serviceSummary);
    });
    const filePath = this.getTerminalNetworkSelectionFilePath();

    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await writeTextFileAtomically(filePath, rows.length === 0 ? "" : `${rows.join("\n")}\n`);
  }

  /** Builds a one-line command that makes later child processes join one logical network scope. */
  private buildTerminalRoutingScript(network: Pick<LogicalNetwork, "id" | "name">, settings: PortManagerSettings): string {
    const scriptBody = this.buildTerminalRoutingScriptBody(network.id, network.name, settings);
    const scriptPath = this.writeTerminalHookScript(
      this.buildTerminalHookScriptFileName("attach", network.id, scriptBody),
      scriptBody,
    );

    return `. ${shellQuote(scriptPath)}`;
  }

  /** Builds the full attach bootstrap stored in globalStorage and sourced by the shell. */
  private buildTerminalRoutingScriptBody(networkId: string, networkName: string, settings: PortManagerSettings): string {
    // Per-terminal attach must scaffold too — the window-binding path alone
    // never fires for terminals attached individually (docs/per-network-env.md).
    ensureNetworkEnvFileScaffold(networkId, networkName, this.registry.getSnapshot().networks);
    const hookLibraryPath = preparePersistentNativeHookLibrary(this.context.asAbsolutePath(getHookLibraryRelativePath()));
    const agentMainPath = this.context.asAbsolutePath(path.join("out", "src", "agent", "agent-main.js"));
    const nativeAgentPath = this.context.asAbsolutePath(path.join("media", "native", "portmanager_agent"));
    const nativeContainerMapPath = this.context.asAbsolutePath(path.join("media", "native", "portmanager_container_map"));
    const asdfShimLauncherPath = this.context.asAbsolutePath(getAsdfShimLauncherRelativePath());
    const runtimeCommandShimPath = this.context.asAbsolutePath(getRuntimeCommandShimRelativePath());
    const runtimeShimDirectory = prepareRuntimeShimLauncherDirectory(
      this.context.globalStorageUri.fsPath,
      asdfShimLauncherPath,
      runtimeCommandShimPath,
    );
    const networkDnsAlias = normalizeBrowserDnsHostname(networkName);
    // Address-only routing keeps isolation in the loopback IP itself, so the
    // singleton agent socket is not part of the terminal attach invariant.
    const agentRequired = !usesLoopbackAddressOnlyRouting(settings);
    const loopbackHost = loopbackAddressForNetwork(networkId);
    const terminalLoopbackMode = resolveTerminalLoopbackAddressRoutingMode(settings);
    const shellEnvRestorePath = prepareShellEnvRestoreScript(this.context.globalStorageUri.fsPath, hookLibraryPath, {
      networkId,
      networkName,
      networkDnsAlias,
      agentSocketPath: getAgentSocketPath(),
      agentMainPath,
      agentExecutablePath: nativeAgentPath,
      containerMapHelperPath: nativeContainerMapPath,
      globalRouteTablePath: getDefaultRouteTablePath(),
      hostAccessFilePath: getDefaultHostAccessBindingsPath(),
      settings,
      composeRoutingFilePath: this.getComposeProjectRoutingFilePath(networkId),
      terminalAttachmentMarkerDirectoryPath: this.getTerminalAttachmentMarkerDirectoryPath(),
      composeLogicalPorts: this.getComposeLogicalPortsForNetwork(networkId),
      dockerShimPath: runtimeCommandShimPath,
    });
    const preloadVariable = process.platform === "darwin" ? "DYLD_INSERT_LIBRARIES" : "LD_PRELOAD";
    const preloadHintVariable = process.platform === "darwin" ? "PORT_MANAGER_DYLD_INSERT_LIBRARIES" : "PORT_MANAGER_LD_PRELOAD";
    const commands = [
      buildTerminalAttachmentMarkerRemoveShell(),
      shellRemovePathListEntry(preloadVariable, hookLibraryPath),
      ...(runtimeShimDirectory === undefined ? [] : [shellRemovePathListEntry("PATH", runtimeShimDirectory)]),
      `unset PORT_MANAGER_TERMINAL_SESSION_ID PORT_MANAGER_TERMINAL_SESSION_NETWORK_ID PORT_MANAGER_TERMINAL_PROCESS_GROUP_ID ${EXPERIMENTAL_ROUTE_OWNERSHIP_MODE_ENV} ${ESCAPED_SERVER_RESPAWN_ENV} ${AGENT_REQUIRED_ENV} ${NETWORK_IS_GLOBAL_ENV}`,
      "unset PORT_MANAGER_HOOK_DISABLED",
      shellExport("PORT_MANAGER_HOOK", "1"),
      shellExport("PORT_MANAGER_RUNTIME_SHIM_READY", "0"),
      shellExport("PORT_MANAGER_NETWORK_ID", networkId),
      shellExport("PORT_MANAGER_NETWORK_NAME", networkName),
      networkDnsAlias === undefined
        ? `unset ${NETWORK_DNS_ALIAS_ENV}`
        : shellExport(NETWORK_DNS_ALIAS_ENV, networkDnsAlias),
      shellExport("PORT_MANAGER_ROUTE_TABLE_NETWORK_ID", networkId),
      shellExport("PORT_MANAGER_BORROWED_NETWORK_ID", networkId),
      shellExport("NEWDLOPS_PM_NETWORK_ID", networkId),
      shellExport("NEWDLOPS_PM_BORROWED_NETWORK_ID", networkId),
      buildLoopbackIdentityExportShell(loopbackHost, terminalLoopbackMode),
      shellExport("PORT_MANAGER_AGENT_SOCKET", getAgentSocketPath()),
      buildAgentNetworkTokenShellExport(getAgentSocketPath(), networkId),
      shellExport("PORT_MANAGER_AGENT_MAIN", agentMainPath),
      shellExport("PORT_MANAGER_AGENT_EXECUTABLE", nativeAgentPath),
      shellExport("PORT_MANAGER_CONTAINER_MAP_HELPER", nativeContainerMapPath),
      shellExport(DOCKER_SHIM_PATH_ENV, runtimeCommandShimPath),
      shellExport("PORT_MANAGER_PRELOAD_REPAIR", "1"),
      shellExport(preloadHintVariable, hookLibraryPath),
      shellExport("PORT_MANAGER_ROUTES_FILE", getRouteTablePathForNetwork(networkId)),
      shellExport("PORT_MANAGER_GLOBAL_ROUTES_FILE", getDefaultRouteTablePath()),
      shellExport("PORT_MANAGER_HOST_ACCESS_FILE", getDefaultHostAccessBindingsPath()),
      shellExport("PORT_MANAGER_COMPOSE_REFRESH_WAIT_MS", "3000"),
      shellExport("PORT_MANAGER_TERMINAL_ATTACHMENT_DIR", this.getTerminalAttachmentMarkerDirectoryPath()),
      shellExport("PORT_MANAGER_COMPOSE_LOGICAL_PORTS", this.getComposeLogicalPortsForNetwork(networkId).join(",")),
      /*
       * Docker/Podman PATH shims load the Compose routing library only when a
       * runtime command is actually invoked. Embedding its ~48KB function body
       * here made every attach parse Docker logic even when Docker was unused.
       */
      shellExport("PORT_MANAGER_COMPOSE_ROUTING_FILE", this.getComposeProjectRoutingFilePath(networkId)),
      shellExport("PORT_MANAGER_SCAN_RANGE", String(settings.scanRange)),
      shellExport("PORT_MANAGER_ROUTING_MODE", settings.routingMode),
      shellExport(AGENT_REQUIRED_ENV, agentRequired ? "1" : "0"),
      settings.escapedServerRespawn
        ? shellExport(ESCAPED_SERVER_RESPAWN_ENV, "1")
        : `unset ${ESCAPED_SERVER_RESPAWN_ENV}`,
      settings.experimentalRouteOwnershipMode !== "process"
        ? shellExport(EXPERIMENTAL_ROUTE_OWNERSHIP_MODE_ENV, settings.experimentalRouteOwnershipMode)
        : `unset ${EXPERIMENTAL_ROUTE_OWNERSHIP_MODE_ENV}`,
      shellExport("PORT_MANAGER_VIRTUAL_PORT_START", String(settings.virtualPortRangeStart)),
      shellExport("PORT_MANAGER_VIRTUAL_PORT_END", String(settings.virtualPortRangeEnd)),
      shellExport("PORT_MANAGER_FIXED_PROTOCOL_PORTS", settings.fixedProtocolPorts.join(",")),
      shellExport("PORT_MANAGER_PRESERVE_LISTEN_PORTS", settings.preservedListenPorts.join(",")),
      shellExport(ROUTE_TABLE_TTL_SECONDS_ENV, String(settings.routeTableTtlSeconds)),
      shellPrependLibrary(preloadVariable, hookLibraryPath),
    ];
    commands.push(buildLoopbackAddressRoutingShell(loopbackHost, terminalLoopbackMode));
    if (agentRequired) {
      commands.push(buildAgentDaemonEnsureShell(process.execPath));
      commands.push(`if [ "\${PORT_MANAGER_HOOK_DAEMON_STARTED:-0}" != "1" ]; then return 1 2>/dev/null || exit 1; fi`);
    } else {
      commands.push(shellExport("PORT_MANAGER_HOOK_DAEMON_STARTED", "0"));
    }
    if (process.platform === "darwin" && shellEnvRestorePath !== undefined) {
      commands.push(buildShellEnvRestoreSelectionShell(this.context.globalStorageUri.fsPath, shellEnvRestorePath));
    }

    if (runtimeShimDirectory !== undefined) {
      commands.push(
        shellExport(RUNTIME_SHIM_DIRECTORY_ENV, runtimeShimDirectory),
        shellPrependPathListEntry("PATH", runtimeShimDirectory),
        "hash -r 2>/dev/null || true",
      );
    }

    commands.push(
      buildRuntimeShimReadinessShell(runtimeShimDirectory),
      `if [ "\${PORT_MANAGER_RUNTIME_SHIM_READY:-0}" != "1" ]; then return 1 2>/dev/null || exit 1; fi`,
      buildTerminalSessionIsolationShell(),
      buildTerminalAttachmentMarkerWriteShell(),
      buildTerminalTitleShell(buildPortManagerTerminalTitle(networkName)),
      agentRequired
        ? `if [ "\${PORT_MANAGER_HOOK_DAEMON_STARTED:-0}" = "1" ]; then printf '%s\\n' ${shellQuote(
            `Port Manager routing active for ${networkName} (${networkId}). Restart servers launched before attach.`,
          )}; fi`
        : `printf '%s\\n' ${shellQuote(
            `Port Manager loopback routing active for ${networkName} (${networkId}). Restart servers launched before attach.`,
          )}`,
    );

    return commands.join("\n");
  }

  /** Builds a one-line shell command that removes native routing variables from the current shell. */
  private buildTerminalDetachScript(): string {
    const scriptBody = this.buildTerminalDetachScriptBody();
    const scriptPath = this.writeTerminalHookScript(
      this.buildTerminalHookScriptFileName("detach", "global", scriptBody),
      scriptBody,
    );
    return `. ${shellQuote(scriptPath)}`;
  }

  /** Builds the full detach bootstrap stored in globalStorage and sourced by the shell. */
  private buildTerminalDetachScriptBody(): string {
    if (process.platform === "darwin") return [
      'if [ -n "${PORT_MANAGER_NETWORK_BROKER_SOCKET:-}" ]; then',
      "  printf '%s\\n' 'Use Port Manager Detach in VS Code to open a fresh host shell.' >&2",
      "  return 1 2>/dev/null || exit 1", "fi",
      "unset PORT_MANAGER_NETWORK_ID PORT_MANAGER_NETWORK_NAME PORT_MANAGER_NETWORK_BROKER_SOCKET",
      "export PORT_MANAGER_HOOK_DISABLED=1 PORT_MANAGER_HOOK=0", "",
    ].join("\n");
    const hookLibraryPath = getPersistentNativeHookLibraryPath(this.context.asAbsolutePath(getHookLibraryRelativePath()));
    const asdfShimLauncherPath = this.context.asAbsolutePath(getAsdfShimLauncherRelativePath());
    const runtimeCommandShimPath = this.context.asAbsolutePath(getRuntimeCommandShimRelativePath());
    const runtimeShimDirectory = prepareRuntimeShimLauncherDirectory(
      this.context.globalStorageUri.fsPath,
      asdfShimLauncherPath,
      runtimeCommandShimPath,
    );
    // macOS detachment above requires a fresh trusted shell because its kernel policy cannot be relaxed.
    const preloadVariable = "LD_PRELOAD";
    const variables = [
      "PORT_MANAGER_HOOK",
      "PORT_MANAGER_HOOK_DISABLED",
      "PORT_MANAGER_NETWORK_ID",
      "PORT_MANAGER_NETWORK_NAME",
      NETWORK_DNS_ALIAS_ENV,
      "PORT_MANAGER_ROUTE_TABLE_NETWORK_ID",
      "PORT_MANAGER_BORROWED_NETWORK_ID",
      "NEWDLOPS_PM_NETWORK_ID",
      "NEWDLOPS_PM_BORROWED_NETWORK_ID",
      "PORT_MANAGER_TERMINAL_SESSION_ID",
      "PORT_MANAGER_TERMINAL_SESSION_NETWORK_ID",
      "PORT_MANAGER_TERMINAL_PROCESS_GROUP_ID",
      EXPERIMENTAL_ROUTE_OWNERSHIP_MODE_ENV,
      ESCAPED_SERVER_RESPAWN_ENV,
      "PORT_MANAGER_AGENT_SOCKET",
      "PORT_MANAGER_AGENT_NETWORK_TOKEN",
      "PORT_MANAGER_AGENT_MAIN",
      "PORT_MANAGER_AGENT_EXECUTABLE",
      "PORT_MANAGER_CONTAINER_MAP_HELPER",
      DOCKER_SHIM_PATH_ENV,
      "PORT_MANAGER_PRELOAD_REPAIR",
      "PORT_MANAGER_HOOK_DAEMON_STARTED",
      "PORT_MANAGER_RUNTIME_SHIM_READY",
      "PORT_MANAGER_ROUTES_FILE",
      "PORT_MANAGER_GLOBAL_ROUTES_FILE",
      "PORT_MANAGER_COMPOSE_ROUTING_FILE",
      "PORT_MANAGER_COMPOSE_LOGICAL_PORTS",
      "PORT_MANAGER_COMPOSE_REFRESH_WAIT_MS",
      "PORT_MANAGER_HOST_ACCESS_FILE",
      "PORT_MANAGER_TERMINAL_ATTACHMENT_DIR",
      "PORT_MANAGER_SCAN_RANGE",
      "PORT_MANAGER_ROUTING_MODE",
      "PORT_MANAGER_VIRTUAL_PORT_START",
      "PORT_MANAGER_VIRTUAL_PORT_END",
      "PORT_MANAGER_FIXED_PROTOCOL_PORTS",
      "PORT_MANAGER_PRESERVE_LISTEN_PORTS",
      ACTUAL_LOOPBACK_HOST_ENV,
      NETWORK_LOOPBACK_HOST_ENV,
      "PORT_MANAGER_DYLD_INSERT_LIBRARIES",
      "PORT_MANAGER_LD_PRELOAD",
      RUNTIME_SHIM_DIRECTORY_ENV,
    ];
    const commands = [
      buildTerminalAttachmentMarkerRemoveShell(),
      buildTerminalTitleShell("Port Manager: detached"),
      ...variables.map((variable) => `unset ${variable}`),
      "unset __pm_terminal_session_sequence",
      shellExport("PORT_MANAGER_HOOK", "0"),
      shellExport("PORT_MANAGER_HOOK_DISABLED", "1"),
      shellExport("PORT_MANAGER_HOOK_DAEMON_STARTED", "0"),
    ];

    commands.push(shellRemovePathListEntry(preloadVariable, hookLibraryPath));

    if (runtimeShimDirectory !== undefined) {
      commands.push(shellRemovePathListEntry("PATH", runtimeShimDirectory), "hash -r 2>/dev/null || true");
    }

    commands.push(
      "unset -f docker podman docker-compose podman-compose /usr/local/bin/docker /opt/homebrew/bin/docker /usr/bin/docker /bin/docker /Applications/Docker.app/Contents/Resources/bin/docker /usr/local/bin/podman /opt/homebrew/bin/podman /usr/bin/podman /bin/podman /usr/local/bin/docker-compose /opt/homebrew/bin/docker-compose /usr/bin/docker-compose /bin/docker-compose /Applications/Docker.app/Contents/Resources/bin/docker-compose /usr/local/bin/podman-compose /opt/homebrew/bin/podman-compose /usr/bin/podman-compose /bin/podman-compose __port_manager_runtime_first_command __port_manager_runtime_container_subcommand __port_manager_network_id __port_manager_normalize_compose_file_path __port_manager_same_compose_file_path __port_manager_compose_args_reference_file __port_manager_compose_route_for_runtime __port_manager_cwd_matches_workdir __port_manager_container_target_for_runtime __port_manager_shell_quote __port_manager_signal_terminal_attachment_changed __port_manager_compose_command_may_change_endpoints __port_manager_runtime_command_may_reference_container __port_manager_run_runtime_with_container_routing __port_manager_run_compose_command_with_routing __port_manager_run_standalone_compose_with_routing __port_manager_define_absolute_runtime_function 2>/dev/null || true",
    );
    commands.push(`printf '%s\\n' ${shellQuote("Port Manager routing detached from this shell.")}`);

    return commands.join("\n");
  }
}

export interface TerminalRoutingInjectionResult {
  /** True when the command was sent to the selected terminal shell. */
  readonly injected: boolean;
  /** User-facing explanation when automatic injection is unavailable. */
  readonly reason?: string;
}

export interface HostAccessBindingInput {
  /** Existing logical network id. */
  readonly networkId: string;
  /** Network-local logical TCP port that attached apps call. */
  readonly logicalPort: number;
  /** Host-machine address reached by the binding. */
  readonly hostAddress: string;
  /** Host-machine TCP port reached by the binding. */
  readonly hostPort: number;
}

export interface HostPortExposureInput {
  /** Existing logical network id. */
  readonly networkId: string;
  /** Host interface exposed to users, commonly 127.0.0.1. */
  readonly hostAddress: string;
  /** Host TCP port selected by the user. */
  readonly hostPort: number;
  /** Runtime target address. For proxy runtime this is a local or reachable host. */
  readonly targetAddress: string;
  /** Runtime target TCP port. */
  readonly targetPort: number;
}

export interface ComposePublishedPortsInput {
  /** Logical network whose attached clients should see these compose endpoints. */
  readonly networkId: string;
  /** Compose project name shown in UI and route diagnostics. */
  readonly projectName: string;
  /** Runtime CLI that owns the discovered compose project. */
  readonly runtime?: "docker" | "podman";
  /** Working directory used for daemon route rows and cwd fallback matching. */
  readonly cwd?: string;
  /** Compose files that describe the project, when known. */
  readonly composeFiles?: readonly string[];
  /** Optional mutating flow that releases the original Docker-published ports. */
  readonly composeMutation?: ComposePublishMutationInput;
  /** Existing hidden clone state recovered from Port Manager clone discovery. */
  readonly existingMutation?: ComposePortMutationState;
  /** Published service endpoints to register into this logical network. */
  readonly ports: readonly ComposePublishedPortInput[];
}

export interface ComposePublishMutationInput {
  /** Clone changes project name; in-place recreates the original compose project. */
  readonly mode?: ComposePortMutationMode;
  /** Explicit confirmation for clone attach of stateful services with persistent mounts. */
  readonly allowStatefulClone?: boolean;
  /** Optional exact Compose project name for the hidden clone. */
  readonly attachedProjectName?: string;
  /** Runtime CLI that owns the discovered compose services. */
  readonly runtime: "docker" | "podman";
  /** Directory where compose commands should resolve relative files. */
  readonly workingDirectory?: string;
  /** Compose config files discovered from runtime labels. */
  readonly composeFiles?: readonly string[];
  /** Existing clone id/name lineage to preserve when copying a Port Manager clone. */
  readonly sourceContainerMappings?: readonly ComposeContainerMutationMapping[];
  /** Existing clone volumes that should seed a copied hidden Compose project. */
  readonly sourceClonedVolumes?: readonly ComposeVolumeMutationMapping[];
  /** Rebase repository-owned bind mounts when copying into another worktree. */
  readonly workspacePathMapping?: WorkspacePathMapping;
  /** Copy defined services that currently have no running published endpoint. */
  readonly copyStoppedServices?: boolean;
}

export interface ComposePublishedPortInput {
  /** Compose service that owns the container-side listener. */
  readonly serviceName: string;
  /** Public/logical port that attached terminal clients should keep using. */
  readonly logicalPort: number;
  /** Docker-published host address reachable from the extension host. */
  readonly actualHostAddress: string;
  /** Docker-published host port, often allocated from a hidden range. */
  readonly actualHostPort: number;
  /** Compose-internal service port that must stay unchanged in Docker networking. */
  readonly containerPort?: number;
  /** Optional named protocol label such as postgresql, mysql, redis, or http. */
  readonly protocolName?: string;
}

/** Includes VS Code integrated terminals in the same model as OS-discovered shells. */
async function listVscodeTerminalCandidates(
  processRows: readonly ProcessTableRow[],
): Promise<readonly TerminalCandidate[]> {
  const terminals: Array<TerminalCandidate | undefined> = await Promise.all(
    vscode.window.terminals.map(async (terminal) => {
      let pid: number | undefined;

      try {
        pid = await terminal.processId;
      } catch {
        pid = undefined;
      }

      if (pid === undefined) {
        return undefined;
      }

      const processContext = findTerminalProcessContext(processRows, pid);
      return {
        pid,
        parentPid: processContext?.parentPid,
        processGroupId: processContext?.processGroupId,
        terminalId: processContext?.terminalId,
        name: terminal.name,
        windowTitle: terminal.name,
        command: terminal.name,
        vscodeTerminal: true,
      } satisfies TerminalCandidate;
    }),
  );

  return terminals.filter((candidate): candidate is TerminalCandidate => candidate !== undefined);
}

interface TerminalProcessContext {
  readonly parentPid?: number;
  readonly processGroupId?: number;
  readonly terminalId?: string;
}

/** Enriches VS Code terminal API rows with OS process identity used for grouping and control. */
function findTerminalProcessContext(
  processRows: readonly ProcessTableRow[],
  terminalProcessId: number,
): TerminalProcessContext | undefined {
  const processContext = buildProcessTreeContext(processRows, terminalProcessId);
  if (processContext === undefined) {
    return undefined;
  }

  const processGroupId = processContext.row.processGroupId;
  const terminalId =
    processContext.row.terminalId ??
    processRows.find((row) => row.processGroupId === processGroupId && row.terminalId !== undefined)?.terminalId;

  return {
    parentPid: processContext.row.parentPid,
    processGroupId,
    terminalId,
  };
}

function requireNetwork(network: LogicalNetwork | undefined, networkId: string): LogicalNetwork {
  if (network === undefined) {
    throw new Error(`Unknown logical network: ${networkId}`);
  }

  return network;
}

/** Converts command/API input into the persisted compose endpoint contract. */
function normalizeComposePublishedPort(input: ComposePublishedPortInput): ComposePublishedPort {
  assertTcpPort(input.logicalPort, "Logical compose port");
  assertTcpPort(input.actualHostPort, "Actual compose host port");
  const containerPort = input.containerPort ?? input.logicalPort;
  assertTcpPort(containerPort, "Compose container port");

  return {
    serviceName: assertNonEmptyString(input.serviceName, "Compose service name"),
    // Compose-internal ports are Docker service endpoints. The logical port is
    // the public port attached terminals already call, and it routes to the
    // hidden host publish created by the compose mutator.
    logicalPort: input.logicalPort,
    actualHostAddress: assertNonEmptyString(input.actualHostAddress, "Compose published host address"),
    actualHostPort: input.actualHostPort,
    containerPort,
    protocol: "tcp",
    ...(input.protocolName !== undefined && input.protocolName.trim().length > 0
      ? { protocolName: input.protocolName.trim() }
      : {}),
  };
}

interface ComposeRouteConflict {
  readonly attachment: ComposeAttachment;
  readonly existingPort: ComposePublishedPort;
  readonly requestedPort: ComposePublishedPort;
}

interface ComposeRuntimeOwnerConflict {
  readonly attachment: ComposeAttachment;
  readonly runtime: "docker" | "podman";
  readonly projectName: string;
}

function findEquivalentComposeAttachment(
  attachments: readonly ComposeAttachment[],
  requested: ComposeAttachment,
  input: ComposePublishedPortsInput,
): ComposeAttachment | undefined {
  return attachments.find(
    (attachment) =>
      isRestorableComposeAttachment(attachment) &&
      attachment.networkId === requested.networkId &&
      composeAttachmentMatchesInput(attachment, requested, input) &&
      requestedComposePortsAreAlreadyAttached(attachment.ports, requested.ports),
  );
}

function composeAttachmentMatchesInput(
  attachment: ComposeAttachment,
  requested: ComposeAttachment,
  input: ComposePublishedPortsInput,
): boolean {
  if (input.existingMutation !== undefined) {
    const mutation = attachment.mutation;
    return (
      mutation !== undefined &&
      mutation.originalProjectName === input.existingMutation.originalProjectName &&
      mutation.attachedProjectName === input.existingMutation.attachedProjectName &&
      sameStringList(mutation.composeFiles, input.existingMutation.composeFiles)
    );
  }

  if (input.composeMutation !== undefined) {
    const mutation = attachment.mutation;
    const requestedMode = input.composeMutation.mode ?? "clone";
    const requestedComposeFiles = input.composeMutation.composeFiles ?? input.composeFiles ?? [];
    if (requestedMode === "in-place" && mutation === undefined) {
      return (
        attachment.projectName === requested.projectName &&
        sameStringList(attachment.composeFiles, requestedComposeFiles)
      );
    }

    return (
      mutation !== undefined &&
      mutation.mode === requestedMode &&
      mutation.originalProjectName === requested.projectName &&
      (input.composeMutation.attachedProjectName === undefined ||
        mutation.attachedProjectName === input.composeMutation.attachedProjectName) &&
      sameStringList(mutation.composeFiles, requestedComposeFiles)
    );
  }

  return (
    attachment.mutation === undefined &&
    attachment.projectName === requested.projectName &&
    sameStringList(attachment.composeFiles, requested.composeFiles)
  );
}

function requestedComposePortsAreAlreadyAttached(
  existingPorts: readonly ComposePublishedPort[],
  requestedPorts: readonly ComposePublishedPort[],
): boolean {
  const existingPortKeys = new Set(existingPorts.map(composeServiceRouteKey));
  return requestedPorts.every((port) => existingPortKeys.has(composeServiceRouteKey(port)));
}

function findComposeRouteConflict(
  attachments: readonly ComposeAttachment[],
  requested: ComposeAttachment,
): ComposeRouteConflict | undefined {
  for (const attachment of attachments) {
    if (attachment.id === requested.id || attachment.networkId !== requested.networkId) {
      continue;
    }

    for (const existingPort of attachment.ports) {
      const requestedPort = requested.ports.find(
        (port) => port.protocol === existingPort.protocol && port.logicalPort === existingPort.logicalPort,
      );
      if (requestedPort !== undefined) {
        return { attachment, existingPort, requestedPort };
      }
    }
  }

  return undefined;
}

function formatComposeRouteConflictMessage(
  network: LogicalNetwork,
  requested: ComposeAttachment,
  conflict: ComposeRouteConflict,
): string {
  const existingProjectName = conflict.attachment.mutation?.attachedProjectName ?? conflict.attachment.projectName;
  return (
    `Compose route already exists for logical port ${conflict.requestedPort.logicalPort}/${conflict.requestedPort.protocol} ` +
    `in "${network.name}" from project "${existingProjectName}" service "${conflict.existingPort.serviceName}". ` +
    `Detach that Compose route or choose another logical network before attaching "${requested.projectName}".`
  );
}

function findRequestedComposeRuntimeOwnerConflict(
  attachments: readonly ComposeAttachment[],
  requested: ComposeAttachment,
  input: ComposePublishedPortsInput,
): ComposeRuntimeOwnerConflict | undefined {
  if (input.existingMutation !== undefined) {
    return findComposeRuntimeOwnerConflict(
      attachments,
      requested,
      input.existingMutation.runtime,
      input.existingMutation.attachedProjectName,
    );
  }

  const requestedAttachedProjectName = normalizeOptionalString(input.composeMutation?.attachedProjectName);
  if (input.composeMutation !== undefined && requestedAttachedProjectName !== undefined) {
    return findComposeRuntimeOwnerConflict(
      attachments,
      requested,
      input.composeMutation.runtime,
      requestedAttachedProjectName,
    );
  }

  return undefined;
}

function findComposeRuntimeOwnerConflict(
  attachments: readonly ComposeAttachment[],
  requested: ComposeAttachment,
  runtime: "docker" | "podman",
  projectName: string,
): ComposeRuntimeOwnerConflict | undefined {
  for (const attachment of attachments) {
    if (
      attachment.id === requested.id ||
      attachment.networkId === requested.networkId ||
      !isRestorableComposeAttachment(attachment)
    ) {
      continue;
    }

    if (composeAttachmentRuntimes(attachment).includes(runtime) && composeRuntimeProjectName(attachment) === projectName) {
      return { attachment, runtime, projectName };
    }
  }

  return undefined;
}

function formatComposeRuntimeOwnerConflictMessage(conflict: ComposeRuntimeOwnerConflict): string {
  return `Compose project is already attached to another logical network: ${conflict.runtime}:${conflict.projectName}.`;
}

function composeServiceRouteKey(port: ComposePublishedPort): string {
  return `${port.serviceName}:${port.protocol}:${port.logicalPort}:${port.containerPort}`;
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function buildComposeProjectRoutingRows(
  attachments: readonly ComposeAttachment[],
): readonly ComposeProjectRoutingRow[] {
  return attachments.flatMap((attachment) => {
    const mutation = attachment.mutation;
    if (!isRoutableComposeAttachment(attachment)) {
      return [];
    }

    if (mutation === undefined) {
      const routingFiles = splitGeneratedComposeRoutingFiles(attachment.composeFiles);
      const workingDirectory = attachment.workingDirectory ?? composeWorkingDirectoryFromFiles(routingFiles.composeFiles);
      if (workingDirectory === undefined || attachment.projectName.trim().length === 0) {
        return [];
      }
      const containerMappings = inferContainerMappingsFromComposeRoutingFiles({
        attachedProjectName: attachment.projectName,
        composeFiles: attachment.composeFiles,
        serviceNames: attachment.ports.map((port) => port.serviceName),
      });
      // As-is compose rows have no generated override, so the runtime project is
      // both the original and attached name. Leaving it empty would make shims
      // guess from the workdir basename, which breaks named compose projects.
      const originalProjectName =
        routingFiles.overrideFile === undefined
          ? attachment.projectName
          : inferOriginalComposeProjectNameForRouting(workingDirectory, routingFiles.composeFiles, attachment.projectName);

      return composeAttachmentRuntimes(attachment).map((runtime) => ({
        networkId: attachment.networkId,
        runtime,
        workingDirectory,
        composeFiles: routingFiles.composeFiles,
        ...(originalProjectName !== undefined ? { originalProjectName } : {}),
        attachedProjectName: attachment.projectName,
        ...(routingFiles.overrideFile !== undefined ? { overrideFile: routingFiles.overrideFile } : {}),
        ...(containerMappings.length > 0 ? { containerMappings } : {}),
      }));
    }

    if (mutation.mode !== "in-place" && mutation.attachedProjectName === mutation.originalProjectName) {
      return [];
    }

    const workingDirectory = composeAttachmentWorkingDirectory(attachment);
    if (workingDirectory === undefined) {
      return [];
    }

    const routingFiles = splitGeneratedComposeRoutingFiles(mutation.composeFiles);
    const inferredContainerMappings = inferContainerMappingsFromComposeRoutingFiles({
      attachedProjectName: mutation.attachedProjectName,
      composeFiles: [mutation.overrideFile, ...mutation.composeFiles],
      serviceNames: mutation.services,
    });
    const containerMappings = mergeComposeRoutingContainerMappings(
      mutation.containerMappings ?? [],
      inferredContainerMappings,
    );

    return [
      {
        networkId: attachment.networkId,
        runtime: mutation.runtime,
        workingDirectory,
        composeFiles: routingFiles.composeFiles,
        originalProjectName: mutation.originalProjectName,
        attachedProjectName: mutation.attachedProjectName,
        overrideFile: routingFiles.overrideFile ?? mutation.overrideFile,
        ...(containerMappings.length > 0 ? { containerMappings } : {}),
      },
    ];
  });
}

function mergeComposeRoutingContainerMappings(
  primaryMappings: readonly ComposeContainerMutationMapping[],
  fallbackMappings: readonly ComposeContainerMutationMapping[],
): readonly ComposeContainerMutationMapping[] {
  if (fallbackMappings.length === 0) {
    return primaryMappings;
  }
  if (primaryMappings.length === 0) {
    return fallbackMappings;
  }

  const fallbackServiceNames = new Set(fallbackMappings.map((mapping) => mapping.serviceName));
  const primaryMappingsWithoutFallback = primaryMappings.filter((mapping) => {
    const serviceName = composeRoutingContainerMappingTargetServiceName(mapping);
    return serviceName === undefined || !fallbackServiceNames.has(serviceName);
  });

  return [
    ...primaryMappingsWithoutFallback,
    ...mergeComposeContainerMappingLineage(primaryMappings, fallbackMappings),
  ];
}

function composeRoutingContainerMappingTargetServiceName(
  mapping: ComposeContainerMutationMapping,
): string | undefined {
  if (mapping.serviceName.startsWith(CONTAINER_ALIAS_SERVICE_PREFIX)) {
    const serviceName = mapping.serviceName.slice(CONTAINER_ALIAS_SERVICE_PREFIX.length);
    return serviceName.length > 0 ? serviceName : undefined;
  }

  return mapping.serviceName.length > 0 ? mapping.serviceName : undefined;
}

function composeAttachmentRuntimes(attachment: ComposeAttachment): ReadonlyArray<"docker" | "podman"> {
  if (attachment.runtime !== undefined) {
    return [attachment.runtime];
  }

  return ["docker", "podman"];
}

function containerRuntimeSettingsForAttachment(
  settings: ReturnType<typeof readContainerRuntimeSettings>,
  attachment: ComposeAttachment,
): ReturnType<typeof readContainerRuntimeSettings> {
  const runtime = attachment.runtime ?? attachment.mutation?.runtime;
  if (runtime === undefined) {
    return settings;
  }

  return {
    ...settings,
    containerRuntime: runtime,
  };
}

/** Scope lifecycle repair by runtime and Compose identity; missing metadata conservatively covers that runtime. */
function containerRuntimeChangeNetworkIds(
  changes: readonly ContainerRuntimeChange[],
  attachments: readonly ComposeAttachment[],
  settings: ReturnType<typeof readContainerRuntimeSettings>,
): readonly string[] {
  const networkIds = new Set<string>();
  const restorable = attachments.filter(isRestorableComposeAttachment);
  for (const change of changes) {
    let affected = restorable.filter((attachment) => {
      const runtime = containerRuntimeSettingsForAttachment(settings, attachment).containerRuntime;
      return runtime === "auto" || runtime === change.runtime;
    });
    if (change.composeProject !== undefined) {
      affected = affected.filter((attachment) =>
        [attachment.projectName, attachment.mutation?.originalProjectName, attachment.mutation?.attachedProjectName].includes(change.composeProject),
      );
    } else if (change.containerId !== undefined) {
      const eventId = change.containerId;
      const known = affected.filter((attachment) => attachment.mutation?.containerMappings?.some((mapping) =>
        [mapping.originalContainerId, mapping.attachedContainerId].some((id) =>
          id.length > 0 && (id.startsWith(eventId) || eventId.startsWith(id)),
        ),
      ));
      // A new/unknown ID may belong to any attached project; only narrow when its ownership is known.
      if (known.length > 0) {
        affected = known;
      }
    }
    for (const attachment of affected) {
      networkIds.add(attachment.networkId);
    }
  }
  return [...networkIds];
}

function composeWorkingDirectoryFromFiles(composeFiles: readonly string[]): string | undefined {
  const firstFile = composeFiles.find((file) => file.trim().length > 0);
  return firstFile === undefined ? undefined : path.dirname(firstFile);
}

function composeAttachmentWorkingDirectory(attachment: ComposeAttachment): string | undefined {
  return (
    attachment.mutation?.workingDirectory ??
    attachment.workingDirectory ??
    composeWorkingDirectoryFromFiles(attachment.composeFiles)
  );
}

function stringifyPersistedNetworkState(state: LogicalNetworkRegistryState): string {
  return JSON.stringify(state);
}

/** Array/property order is not a runtime change; removals must still clean their former network's routes. */
function changedComposeAttachmentNetworkIds(
  previous: readonly ComposeAttachment[],
  current: readonly ComposeAttachment[],
): readonly string[] {
  const previousById = new Map(previous.map((attachment) => [attachment.id, attachment]));
  const networkIds = new Set<string>();
  for (const attachment of current) {
    const before = previousById.get(attachment.id);
    previousById.delete(attachment.id);
    if (!isDeepStrictEqual(before, attachment)) {
      if (before !== undefined) networkIds.add(before.networkId);
      networkIds.add(attachment.networkId);
    }
  }
  for (const removed of previousById.values()) networkIds.add(removed.networkId);
  return [...networkIds];
}

/** True when a persisted compose row should keep participating in live endpoint reconciliation. */
function isRestorableComposeAttachment(attachment: ComposeAttachment): boolean {
  return (
    (attachment.status === "attached" || attachment.status === "error") &&
    attachment.ports.length > 0
  );
}

/** True when a compose row is healthy enough to publish into shell/native routing files. */
function isRoutableComposeAttachment(attachment: ComposeAttachment): boolean {
  return attachment.status === "attached" && attachment.ports.length > 0;
}

function composeRuntimeProjectName(attachment: ComposeAttachment): string {
  return attachment.mutation?.attachedProjectName ?? attachment.projectName;
}

function composeAttachmentOverrideFile(attachment: ComposeAttachment): string | undefined {
  const mutation = attachment.mutation;
  if (mutation !== undefined) {
    return mutation.overrideFile;
  }

  return splitGeneratedComposeRoutingFiles(attachment.composeFiles).overrideFile;
}

/**
 * Matches CLI failures that mean the container daemon itself is unreachable
 * (Docker Desktop stopped, socket missing) rather than a problem with the
 * attachment. These are transient environment states, not attachment errors.
 */
function isDockerDaemonUnavailableError(error: unknown): boolean {
  const message = formatError(error);
  return (
    /cannot connect to the docker daemon/i.test(message) ||
    /is the docker daemon running/i.test(message) ||
    /docker daemon is not running/i.test(message) ||
    /error while dialing.*docker.*\.sock/i.test(message) ||
    /connect ENOENT .*docker\.sock/i.test(message) ||
    /unable to connect to podman/i.test(message)
  );
}

function isComposeOverrideRecoveryError(message: string | undefined): boolean {
  return message?.startsWith("Generated Compose override") === true;
}

function buildMutationlessComposeOverrideRecoveryState(
  attachment: ComposeAttachment,
): ComposePortMutationState | undefined {
  const routingFiles = splitGeneratedComposeRoutingFiles(attachment.composeFiles);
  if (routingFiles.overrideFile === undefined || routingFiles.composeFiles.length === 0) {
    return undefined;
  }

  const runtimes = composeAttachmentRuntimes(attachment);
  if (runtimes.length !== 1) {
    return undefined;
  }

  const workingDirectory = attachment.workingDirectory ?? composeWorkingDirectoryFromFiles(routingFiles.composeFiles);
  const originalProjectName = inferOriginalComposeProjectNameForRouting(
    workingDirectory,
    routingFiles.composeFiles,
    attachment.projectName,
  );
  if (originalProjectName === undefined || originalProjectName === attachment.projectName) {
    return undefined;
  }

  const hiddenPorts = attachment.ports.map(dropComposeProcessId);
  const services = uniqueComposeServiceNames(hiddenPorts.map((port) => port.serviceName));
  if (services.length === 0) {
    return undefined;
  }

  return {
    mode: "clone",
    runtime: runtimes[0]!,
    originalProjectName,
    attachedProjectName: attachment.projectName,
    ...(workingDirectory !== undefined ? { workingDirectory } : {}),
    composeFiles: routingFiles.composeFiles,
    services,
    overrideFile: routingFiles.overrideFile,
    originalPorts: hiddenPorts,
    hiddenPorts,
  };
}

function inferOriginalComposeProjectNameForRouting(
  workingDirectory: string | undefined,
  composeFiles: readonly string[],
  attachedProjectName: string,
): string | undefined {
  for (const composeFile of [...composeFiles].reverse()) {
    const configuredName = readComposeConfiguredProjectNameForRouting(composeFile);
    if (configuredName !== undefined && configuredName !== attachedProjectName) {
      return configuredName;
    }
  }

  const projectDirectory = workingDirectory?.trim() || path.dirname(composeFiles[0] ?? "");
  if (projectDirectory.length === 0) {
    return undefined;
  }

  const projectName = path.basename(path.resolve(projectDirectory)).trim();
  return projectName.length > 0 && projectName !== attachedProjectName ? projectName : undefined;
}

function readComposeConfiguredProjectNameForRouting(composeFile: string): string | undefined {
  try {
    return parseComposeConfiguredProjectNameForRouting(syncFs.readFileSync(composeFile, "utf8"));
  } catch {
    return undefined;
  }
}

function parseComposeConfiguredProjectNameForRouting(text: string): string | undefined {
  for (const rawLine of text.split(/\r?\n/)) {
    if (/^\s/.test(rawLine)) {
      continue;
    }

    const match = /^name\s*:\s*(.*)$/.exec(rawLine);
    if (match === null) {
      continue;
    }

    return parseYamlScalarStringForRouting(match[1] ?? "");
  }

  return undefined;
}

function parseYamlScalarStringForRouting(value: string): string | undefined {
  const scalar = stripYamlInlineCommentForRouting(value).trim();
  if (scalar.length === 0 || scalar === "~" || /^null$/i.test(scalar)) {
    return undefined;
  }

  const quote = scalar[0];
  if ((quote === "'" || quote === "\"") && scalar.endsWith(quote)) {
    return scalar.slice(1, -1);
  }

  return scalar;
}

function stripYamlInlineCommentForRouting(value: string): string {
  let quote: string | undefined;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if ((character === "'" || character === "\"") && (index === 0 || value[index - 1] !== "\\")) {
      quote = quote === character ? undefined : quote ?? character;
      continue;
    }

    if (character === "#" && quote === undefined && (index === 0 || /\s/.test(value[index - 1] ?? ""))) {
      return value.slice(0, index);
    }
  }

  return value;
}

/**
 * Quiet daemon convergence should not poll or recreate compose endpoint routes.
 *
 * Compose attachments declare desired routing, but the actual daemon route is
 * valid only after Docker/Podman reports a running published endpoint. Startup,
 * lifecycle marker bursts, explicit repair, and the background signal refresh
 * use force/foreground refreshes; unchanged file-only convergence does not.
 */
function shouldRefreshComposePublishedPortsFromRuntime(
  attachment: ComposeAttachment,
  options: BackgroundRefreshOptions,
): boolean {
  void attachment;
  return options.force === true || options.background !== true;
}

/**
 * Container id/name rewrites are only runtime-sensitive after compose lifecycle
 * commands or explicit repair. Polling them in the quiet background path adds
 * Docker CLI churn without changing the logical port contract.
 */
function shouldRefreshComposeContainerMappingsFromRuntime(
  attachment: ComposeAttachment,
  options: BackgroundRefreshOptions,
): boolean {
  if (attachment.mutation === undefined) {
    return false;
  }

  return options.force === true || options.background !== true;
}

function filterComposeAttachmentsByNetworkIds(
  attachments: readonly ComposeAttachment[],
  networkIds: readonly string[] | undefined,
): readonly ComposeAttachment[] {
  if (networkIds === undefined) {
    return attachments;
  }

  const networkIdSet = new Set(networkIds);
  return attachments.filter((attachment) => networkIdSet.has(attachment.networkId));
}

function composeRouteCopyFiles(attachment: ComposeAttachment): readonly string[] {
  const mutation = attachment.mutation;
  if (mutation === undefined) {
    return [...attachment.composeFiles];
  }

  // A routing copy must keep the generated override so Docker/Podman shims can
  // still map commands to the already-running hidden clone project.
  return [...mutation.composeFiles, mutation.overrideFile];
}

function isComposeProcessForPort(
  process: ManagedProcess,
  attachment: ComposeAttachment,
  port: ComposePublishedPort,
): boolean {
  return (
    process.source === "compose" &&
    composeRouteProcessKey(process.networkId, process.requestedPort) ===
      composeRouteProcessKey(attachment.networkId, port.logicalPort)
  );
}

function findComposeProcessForPort(
  processes: readonly ManagedProcess[],
  attachment: ComposeAttachment,
  port: ComposePublishedPort,
): ManagedProcess | undefined {
  return processes.find(
    (process) =>
      process.status !== "stopped" &&
      process.actualPort === port.actualHostPort &&
      isComposeProcessForPort(process, attachment, port),
  );
}

function composeRouteProcessKey(networkId: string | undefined, logicalPort: number): string {
  return `${networkId ?? ""}:${logicalPort}`;
}

function composePortsChanged(
  currentPorts: readonly ComposePublishedPort[],
  nextPorts: readonly ComposePublishedPort[],
): boolean {
  return (
    currentPorts.length !== nextPorts.length ||
    currentPorts.some((port, index) => {
      const nextPort = nextPorts[index];
      return (
        nextPort === undefined ||
        port.logicalPort !== nextPort.logicalPort ||
        port.actualHostAddress !== nextPort.actualHostAddress ||
        port.actualHostPort !== nextPort.actualHostPort ||
        port.containerPort !== nextPort.containerPort ||
        port.protocol !== nextPort.protocol ||
        port.serviceName !== nextPort.serviceName ||
        port.protocolName !== nextPort.protocolName ||
        port.processId !== nextPort.processId
      );
    })
  );
}

function mergeComposePortsWithLiveRoutes(
  currentPorts: readonly ComposePublishedPort[],
  livePorts: readonly ComposePublishedPort[],
): readonly ComposePublishedPort[] {
  const livePortsByKey = new Map(livePorts.map((port) => [composeServiceRouteKey(port), port]));
  const currentKeys = new Set(currentPorts.map(composeServiceRouteKey));
  const mergedPorts = currentPorts.map((port) => livePortsByKey.get(composeServiceRouteKey(port)) ?? dropComposeProcessId(port));

  for (const livePort of livePorts) {
    if (!currentKeys.has(composeServiceRouteKey(livePort))) {
      mergedPorts.push(livePort);
    }
  }

  return mergedPorts;
}

function composeAttachmentRuntimeStateChanged(
  current: ComposeAttachment,
  next: ComposeAttachment,
): boolean {
  return (
    current.status !== next.status ||
    current.errorMessage !== next.errorMessage ||
    composePortsChanged(current.ports, next.ports) ||
    composeContainerMappingsChanged(
      current.mutation?.containerMappings ?? [],
      next.mutation?.containerMappings ?? [],
    )
  );
}

function composeContainerMappingsChanged(
  currentMappings: readonly ComposeContainerMutationMapping[],
  nextMappings: readonly ComposeContainerMutationMapping[],
): boolean {
  return (
    currentMappings.length !== nextMappings.length ||
    currentMappings.some((mapping, index) => {
      const nextMapping = nextMappings[index];
      return (
        nextMapping === undefined ||
        mapping.serviceName !== nextMapping.serviceName ||
        mapping.originalContainerId !== nextMapping.originalContainerId ||
        mapping.originalContainerName !== nextMapping.originalContainerName ||
        mapping.attachedContainerId !== nextMapping.attachedContainerId ||
        mapping.attachedContainerName !== nextMapping.attachedContainerName
      );
    })
  );
}

function dropComposeProcessId(port: ComposePublishedPort): ComposePublishedPort {
  return {
    serviceName: port.serviceName,
    logicalPort: port.logicalPort,
    actualHostAddress: port.actualHostAddress,
    actualHostPort: port.actualHostPort,
    containerPort: port.containerPort,
    protocol: port.protocol,
    ...(port.protocolName !== undefined ? { protocolName: port.protocolName } : {}),
  };
}

function syncComposeMutationHiddenPorts(
  mutation: ComposePortMutationState | undefined,
  ports: readonly ComposePublishedPort[],
): ComposePortMutationState | undefined {
  if (mutation === undefined) {
    return undefined;
  }

  const hiddenPorts = ports.map(dropComposeProcessId);
  return {
    ...mutation,
    services: uniqueComposeServiceNames([...mutation.services, ...hiddenPorts.map((port) => port.serviceName)]),
    hiddenPorts,
  };
}

function uniqueComposeServiceNames(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const value of values) {
    if (seen.has(value)) {
      continue;
    }

    seen.add(value);
    result.push(value);
  }

  return result;
}

function isGeneratedRouteTableFile(entryName: string, baseRouteTablePath: string): boolean {
  const parsedPath = path.parse(baseRouteTablePath);
  const extension = parsedPath.ext.length > 0 ? parsedPath.ext : ".json";

  return entryName === parsedPath.base || (entryName.startsWith(`${parsedPath.name}-`) && entryName.endsWith(extension));
}

function isLiveTerminalHookStorageEntry(entryName: string): boolean {
  return (
    entryName === RUNTIME_SHIM_DIRECTORY_NAME ||
    entryName === TERMINAL_HOOK_SCRIPT_DIRECTORY_NAME ||
    entryName.startsWith("portmanager-bash-env")
  );
}

function isGeneratedHostAccessFile(entryName: string, baseHostAccessPath: string): boolean {
  const parsedPath = path.parse(baseHostAccessPath);
  const extension = parsedPath.ext.length > 0 ? parsedPath.ext : ".json";

  return entryName === parsedPath.base || (entryName.startsWith(`${parsedPath.name}-`) && entryName.endsWith(extension));
}

async function removeRoutingFilePaths(filePaths: ReadonlySet<string>): Promise<FileCleanupSummary> {
  return removeFileSystemPaths(filePaths, { recursive: false });
}

async function removeFileSystemPaths(
  filePaths: ReadonlySet<string>,
  options: { readonly recursive: boolean },
): Promise<FileCleanupSummary> {
  let removedFileCount = 0;
  let failedFileCount = 0;

  await Promise.all(
    [...filePaths].map(async (filePath) => {
      try {
        await fs.rm(filePath, { force: true, recursive: options.recursive });
        removedFileCount++;
      } catch {
        failedFileCount++;
      }
    }),
  );

  return {
    removedFileCount,
    failedFileCount,
  };
}

/** Builds the daemon process row that owns one compose published-port route. */
function buildComposeRegisteredProcessInput(
  attachment: ComposeAttachment,
  port: ComposePublishedPort,
  cwd: string | undefined,
): RegisteredProcessInput {
  const protocolLabel = port.protocolName === undefined ? "" : `/${port.protocolName}`;
  // The daemon route table is also the fallback source for native docker shims.
  // It must name the runtime project, not the original compose project, so
  // child processes that lose the compose TSV env still target the clone.
  const runtimeProjectName = composeRuntimeProjectName(attachment);

  return {
    // Docker may hide the concrete owner PID behind a VM or proxy. A later OS
    // listener scan can adopt the real PID when the platform exposes it.
    pid: 0,
    name: `${runtimeProjectName}:${port.serviceName}${protocolLabel}`,
    command: `docker compose service ${attachment.projectName}/${port.serviceName}`,
    cwd: cwd ?? attachment.composeFiles[0] ?? process.cwd(),
    requestedPort: port.logicalPort,
    actualPort: port.actualHostPort,
    host: port.actualHostAddress,
    networkId: attachment.networkId,
    source: "compose",
  };
}

function requireRuntime(
  runtimes: readonly NetworkRuntimeDescriptor[],
  runtimeKind: NetworkRuntimeKind,
): NetworkRuntimeDescriptor {
  const runtime = runtimes.find((item) => item.kind === runtimeKind);
  if (runtime === undefined) {
    throw new Error(`No runtime adapter registered for ${runtimeKind}.`);
  }

  return runtime;
}

/**
 * Logical networks must keep terminal bind ports out of the host namespace.
 * Linux container runtimes lend only a holder network namespace; macOS uses a
 * borrowed-network socket hook that remaps bind/connect before sockets reach
 * the OS. Host-only proxy runtimes can expose ports, but they cannot attach
 * terminals with same-port semantics.
 */
function requireContainerLevelRuntime(runtime: NetworkRuntimeDescriptor): void {
  if (isContainerLevelRuntime(runtime)) {
    return;
  }

  throw new Error(
    `${runtime.name} cannot create logical networks with isolated terminal sockets. ` +
      "Install or select a runtime that isolates terminal sockets before attaching terminals.",
  );
}

/** Window-wide terminal defaults require env collection based native hook routing. */
function requireNativeHelperRuntime(runtime: NetworkRuntimeDescriptor): void {
  if (runtime.kind === "nativeHelper") {
    return;
  }

  throw new Error(
    `${runtime.name} cannot attach every new VS Code terminal from environment variables. ` +
      "Use a Borrowed Network native hook runtime for VS Code-window terminal defaults.",
  );
}

/** True for runtimes selectable when creating a logical network. */
function isContainerLevelRuntime(runtime: NetworkRuntimeDescriptor): boolean {
  return runtime.capabilities.supportsSameInternalPorts && runtime.capabilities.supportsTerminalAttach;
}

/** Native hook runtime is the macOS/Linux borrowed-network implementation. */
function buildNativeHookRuntimeDescriptor(settings: PortManagerSettings): NetworkRuntimeDescriptor | undefined {
  if (!shouldInjectTerminalHook(settings)) {
    return undefined;
  }

  return {
    id: "native-socket-hook",
    name: `Borrowed Network (${nativeHookPlatformName()} Native Hook)`,
    kind: "nativeHelper",
    capabilities: {
      supportsSameInternalPorts: true,
      supportsTerminalAttach: true,
      supportsHostExposure: true,
      requiresPrivilegedHelper: false,
      requiresContainerRuntime: false,
    },
  };
}

function nativeHookPlatformName(): string {
  switch (process.platform) {
    case "darwin":
      return "macOS";
    case "linux":
      return "Linux";
    default:
      return process.platform;
  }
}

/** Returns the packaged helper that can feed input into generic PTY-backed terminals. */
function getTtyInputHelperRelativePath(): string {
  return path.join("media", "native", "portmanager_tty_input");
}

/** Returns the packaged native TCP router helper used for the logical-router data plane. */
function getTcpRouterHelperRelativePath(): string {
  return path.join("media", "native", "portmanager_tcp_router");
}

/** Returns the packaged native process-membership tracker helper. */
function getProcessTrackerHelperRelativePath(): string {
  return path.join("media", "native", "portmanager_process_tracker");
}

/** Returns the packaged native TCP proxy helper used for host exposure data plane. */
function getHostExposureProxyHelperRelativePath(): string {
  return path.join("media", "native", "portmanager_host_exposure_proxy");
}

/** Fails before route rows can persist invalid TCP endpoint state. */
function assertTcpPort(port: number, label: string): void {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${label} must be a TCP port between 1 and 65535.`);
  }
}

/** Normalizes user-provided labels and host fields before they reach route state. */
function assertNonEmptyString(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new Error(`${label} is required.`);
  }

  return normalized;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized === undefined || normalized.length === 0 ? undefined : normalized;
}

/** Prevents duplicate exposure rows before the platform bind call. */
function ensureNoExposureConflict(
  exposures: readonly HostPortExposure[],
  input: HostPortExposureInput,
): void {
  const conflictingExposure = exposures.find(
    (exposure) =>
      exposure.protocol === "tcp" &&
      exposure.hostAddress === input.hostAddress &&
      exposure.hostPort === input.hostPort,
  );

  if (conflictingExposure !== undefined) {
    throw new Error(`Host port already exposed: ${input.hostAddress}:${input.hostPort}`);
  }
}

/** Prevents ambiguous network-local ports before writing hook binding state. */
function ensureNoHostAccessConflict(
  bindings: readonly HostAccessBinding[],
  input: HostAccessBindingInput,
): void {
  const conflictingBinding = bindings.find(
    (binding) =>
      binding.networkId === input.networkId &&
      binding.protocol === "tcp" &&
      binding.logicalPort === input.logicalPort,
  );

  if (conflictingBinding !== undefined) {
    throw new Error(`Host access binding already exists for logical port ${input.logicalPort}.`);
  }
}

function createId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

/** Mirrors route-table.ts filename scoping for per-network Compose routing maps. */
function sanitizeRouteFileScope(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 120);
  return sanitized.length > 0 ? sanitized : "network";
}

/** Builds readable service rows displayed under each network in the external `pm` picker. */
function buildTerminalNetworkServiceSummary(
  networkId: string,
  snapshot: NetworkSnapshot,
): string {
  const entries: string[] = [];
  const seen = new Set<string>();

  // The picker is for choosing the correct logical network, so summarize the
  // owning Compose project/container instead of repeating every routed port.
  const addEntry = (entry: string): void => {
    const normalized = entry.trim();
    if (normalized.length === 0) {
      return;
    }

    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      return;
    }

    seen.add(key);
    entries.push(normalized);
  };

  for (const attachment of snapshot.composeAttachments.filter(
    (item) => item.networkId === networkId && (item.status === "attached" || item.status === "error"),
  )) {
    if (isContainerStyleComposeAttachment(attachment)) {
      for (const containerName of composeAttachmentContainerNames(attachment)) {
        addEntry(formatTerminalNetworkServiceEntry("container", containerName, undefined, attachment.status));
      }
      continue;
    }

    const workingDirectory = composeAttachmentWorkingDirectory(attachment);
    addEntry(formatTerminalNetworkServiceEntry("compose", attachment.projectName, workingDirectory, attachment.status));
  }

  if (entries.length === 0) {
    return "no services";
  }

  return entries.join(TERMINAL_NETWORK_SERVICE_ENTRY_SEPARATOR);
}

function isContainerStyleComposeAttachment(attachment: ComposeAttachment): boolean {
  return (
    attachment.mutation === undefined &&
    attachment.composeFiles.length === 0 &&
    attachment.ports.length > 0 &&
    attachment.ports.every((port) => port.serviceName === attachment.projectName)
  );
}

function composeAttachmentContainerNames(attachment: ComposeAttachment): readonly string[] {
  const names = [...new Set(attachment.ports.map((port) => port.serviceName).filter((name) => name.length > 0))];
  return names.length > 0 ? names : [attachment.projectName];
}

function formatTerminalNetworkServiceEntry(
  kind: "compose" | "container",
  name: string,
  workingDirectory: string | undefined,
  status: ComposeAttachment["status"],
): string {
  const location = workingDirectory === undefined ? "" : ` (${workingDirectory})`;
  const statusSuffix = status === "attached" ? "" : ` [${status}]`;
  return `${kind}: ${name}${location}${statusSuffix}`;
}

/** Serializes one shell-readable network picker row as id, name, attach script, and visible services. */
function serializeTerminalNetworkSelectionRow(
  networkId: string,
  networkName: string,
  scriptPath: string,
  serviceSummary: string,
): string {
  return [networkId, networkName, scriptPath, serviceSummary].map(serializeTerminalNetworkSelectionCell).join("\t");
}

function serializeTerminalNetworkSelectionCell(value: string): string {
  return value.replace(/[\t\r\n]/g, " ").trim();
}

async function writeTextFileAtomically(filePath: string, contents: string): Promise<void> {
  if (await textFileAlreadyMatches(filePath, contents)) {
    return;
  }

  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;

  await fs.writeFile(tempPath, contents, "utf8");
  await fs.rename(tempPath, filePath).catch(async (error) => {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  });
}

/** Keeps mtime-based native TTL readers fresh without changing TSV contents. */
async function writeTextFileAtomicallyOrTouch(filePath: string, contents: string): Promise<void> {
  if (!(await textFileAlreadyMatches(filePath, contents))) {
    await writeTextFileAtomically(filePath, contents);
    return;
  }

  const refreshedAt = new Date();
  await fs.utimes(filePath, refreshedAt, refreshedAt).catch(async (error) => {
    if (!isNodeErrorWithCode(error, "ENOENT")) {
      throw error;
    }
    await writeTextFileAtomically(filePath, contents);
  });
}

/** Serializes a multi-file generation across VS Code extension hosts. */
async function withSharedFileGenerationLock<T>(lockPath: string, action: () => Promise<T>): Promise<T> {
  const release = await acquireSharedFileGenerationLock(lockPath);
  try {
    return await action();
  } finally {
    release();
  }
}

async function acquireSharedFileGenerationLock(lockPath: string): Promise<() => void> {
  const deadlineMs = Date.now() + COMPOSE_PROJECT_ROUTING_WRITE_LOCK_WAIT_MS;

  for (;;) {
    let lockFd: number | undefined;

    try {
      syncFs.mkdirSync(path.dirname(lockPath), { recursive: true });
      lockFd = syncFs.openSync(lockPath, "wx");
      syncFs.writeFileSync(lockFd, `${process.pid}\n${new Date().toISOString()}\n`, "utf8");
      return () => {
        closeFileDescriptor(lockFd);
        try {
          syncFs.rmSync(lockPath, { force: true });
        } catch {
          // A later generation can remove stale locks if this cleanup loses a race.
        }
      };
    } catch (error) {
      if (lockFd !== undefined) {
        closeFileDescriptor(lockFd);
      }

      if (!isNodeErrorWithCode(error, "EEXIST")) {
        throw error;
      }

      removeStaleSharedFileGenerationLock(lockPath);
      if (Date.now() >= deadlineMs) {
        throw new Error(`Timed out waiting for Port Manager routing-file generation lock: ${lockPath}`);
      }

      await delayMilliseconds(100);
    }
  }
}

function removeStaleSharedFileGenerationLock(lockPath: string): void {
  try {
    const ownerText = syncFs.readFileSync(lockPath, "utf8").split(/\r?\n/, 1)[0]?.trim();
    const ownerPid = ownerText === undefined ? undefined : Number.parseInt(ownerText, 10);

    // A crashed/restarted VS Code extension host leaves a very young lock
    // behind. Its PID is authoritative evidence that waiting for the mtime
    // threshold cannot make progress, so reclaim it immediately.
    if (ownerPid !== undefined && Number.isInteger(ownerPid) && ownerPid > 0 && !isProcessAlive(ownerPid)) {
      syncFs.rmSync(lockPath, { force: true });
      return;
    }

    const stats = syncFs.statSync(lockPath);
    if (Date.now() - stats.mtimeMs >= COMPOSE_PROJECT_ROUTING_WRITE_LOCK_STALE_MS) {
      syncFs.rmSync(lockPath, { force: true });
    }
  } catch {
    // Missing lock files are expected between concurrent generation attempts.
  }
}

function delayMilliseconds(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Avoids touching watcher-observed generated files when convergence found no real change. */
async function textFileAlreadyMatches(filePath: string, contents: string): Promise<boolean> {
  try {
    return (await fs.readFile(filePath, "utf8")) === contents;
  } catch (error) {
    if (isNodeErrorWithCode(error, "ENOENT")) {
      return false;
    }

    throw error;
  }
}

/** Synchronous version used while building terminal command snippets. */
function syncTextFileAlreadyMatches(filePath: string, contents: string): boolean {
  try {
    return syncFs.readFileSync(filePath, "utf8") === contents;
  } catch (error) {
    if (isNodeErrorWithCode(error, "ENOENT")) {
      return false;
    }

    throw error;
  }
}

function ensureExecutableScriptMode(filePath: string): void {
  try {
    const executableMode = 0o700;
    if ((syncFs.statSync(filePath).mode & 0o777) !== executableMode) {
      syncFs.chmodSync(filePath, executableMode);
    }
  } catch (error) {
    if (!isNodeErrorWithCode(error, "ENOENT")) {
      throw error;
    }
  }
}

async function readHostAccessBindingsDocument(
  filePath: string,
): Promise<{ readonly updatedAt: string; readonly bindings: readonly HostAccessBinding[] } | undefined> {
  let raw: string;

  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isNodeErrorWithCode(error, "ENOENT")) {
      return undefined;
    }

    throw error;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<{
      readonly updatedAt: unknown;
      readonly bindings: unknown;
    }>;

    if (typeof parsed.updatedAt === "string" && Array.isArray(parsed.bindings)) {
      return {
        updatedAt: parsed.updatedAt,
        bindings: parsed.bindings as readonly HostAccessBinding[],
      };
    }
  } catch {
    // Invalid generated files are rewritten by the next convergence pass.
  }

  return undefined;
}

/**
 * Builds a stable per-compose scope inside a logical network.
 * The readable prefix helps diagnostics, while the hash covers cwd, compose
 * files, runtime, and project names so two compose stacks in one network never
 * share the same routing TSV by row order.
 */
function composeProjectRoutingRowScope(row: ComposeProjectRoutingRow): string {
  const readableName = sanitizeRouteFileScope(row.originalProjectName ?? row.attachedProjectName).slice(0, 48);
  const hash = createHash("sha1")
    .update(
      JSON.stringify({
        runtime: row.runtime,
        workingDirectory: row.workingDirectory,
        composeFiles: row.composeFiles ?? [],
        originalProjectName: row.originalProjectName ?? "",
        attachedProjectName: row.attachedProjectName,
        overrideFile: row.overrideFile ?? "",
      }),
    )
    .digest("hex")
    .slice(0, 12);

  return `${readableName}-${hash}`;
}

/** Builds a UI-safe daemon status when the process service is unavailable. */
function createDisconnectedDaemonStatus(): AgentDaemonStatus {
  return {
    status: "disconnected",
    pid: 0,
    updatedAt: new Date(0).toISOString(),
    listenerCount: 0,
    routeCount: 0,
    monitoringAllListeners: false,
    versionStatus: "unknown",
    restartRequired: false,
  };
}

/** Adapts the broad process service to the lifecycle contract used during owner convergence. */
function createDaemonLifecyclePort(processService: PortManagerProcessService): DaemonLifecyclePort {
  return {
    isAutomaticStartSuspended: () => processService.isAutomaticStartSuspended?.() ?? false,
    getDaemonStatus: () => processService.getSnapshot().daemon,
    start: () => processService.start(),
    restartDaemon: (options) => processService.restartDaemon({ ...options, automatic: true }),
    repairRoutingState: () => processService.repairRoutingState(),
  };
}

/** Uses the common lifecycle result shape when this routing mode has no daemon dependency. */
function daemonReadyWithoutTransition(): DaemonLifecycleConvergenceResult {
  return { transitioned: false, ready: true };
}

/** Represents a failed or backoff-gated daemon pass without allowing stale route consumers to run. */
function daemonNotReady(): DaemonLifecycleConvergenceResult {
  return { transitioned: false, ready: false };
}

/** Builds a UI-safe agent snapshot when the process service is unavailable. */
function createDisconnectedAgentSnapshot(): AgentSnapshot {
  return {
    agentPid: 0,
    daemon: createDisconnectedDaemonStatus(),
    processes: [],
    listeners: [],
    routes: [],
    updatedAt: new Date(0).toISOString(),
  };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Chooses a route scoped to the selected logical network and target port. */
function findMatchingRoute(
  routes: readonly LogicalPortRoute[],
  networkId: string,
  logicalPort: number,
): LogicalPortRoute | undefined {
  return routes.find(
    (route) =>
      route.networkId === networkId &&
      route.logicalPort === logicalPort &&
      isLiveListenRoute(route),
  );
}

function mergeLogicalPortRoutes(
  primaryRoutes: readonly LogicalPortRoute[],
  fallbackRoutes: readonly LogicalPortRoute[],
): readonly LogicalPortRoute[] {
  const routes = new Map<string, LogicalPortRoute>();
  for (const route of primaryRoutes) {
    routes.set(logicalRouteIdentity(route), route);
  }
  for (const route of fallbackRoutes) {
    const identity = logicalRouteIdentity(route);
    if (!routes.has(identity)) {
      routes.set(identity, route);
    }
  }

  return [...routes.values()];
}

function logicalRouteIdentity(route: Pick<LogicalPortRoute, "networkId" | "logicalPort" | "routeDirection">): string {
  return `${route.networkId ?? ""}:${route.logicalPort}:${route.routeDirection === "send" ? "send" : "listen"}`;
}

/** Builds a stable first-match index matching findMatchingRoute's route precedence. */
function buildBrowserProxyRouteTargetIndex(
  routes: readonly LogicalPortRoute[],
  processes: readonly ManagedProcess[] = [],
): Map<string, BrowserNetworkProxyTarget> {
  const targets = new Map<string, BrowserNetworkProxyTarget>();
  for (const route of routes) {
    if (route.networkId === undefined || !isLiveListenRoute(route)) {
      continue;
    }

    const endpointId = browserNetworkProxyEndpointId(route.networkId, route.logicalPort);
    if (targets.has(endpointId)) {
      continue;
    }

    targets.set(endpointId, {
      host: route.host,
      port: route.actualPort,
      ...browserProxyTargetProtocolForRoute(route, processes),
    });
  }

  return targets;
}

/** Routes store socket targets only; browser proxy protocol is recovered from the managed process URL. */
function browserProxyTargetProtocolForRoute(
  route: LogicalPortRoute,
  processes: readonly ManagedProcess[],
): Pick<BrowserNetworkProxyTarget, "protocol"> | Record<string, never> {
  const process =
    (route.processId === undefined ? undefined : processes.find((item) => item.id === route.processId)) ??
    processes.find(
      (item) =>
        item.status === "running" &&
        item.networkId === route.networkId &&
        item.requestedPort === route.logicalPort,
    );

  return browserProxyTargetProtocolFromProcess(process);
}

function browserProxyTargetProtocolForListener(
  listener: ListeningPort,
  processes: readonly ManagedProcess[],
): Pick<BrowserNetworkProxyTarget, "protocol"> | Record<string, never> {
  const process = listener.pid === undefined ? undefined : processes.find((item) => item.pid === listener.pid);
  return browserProxyTargetProtocolFromProcess(process);
}

function browserProxyTargetProtocolFromProcess(
  process: ManagedProcess | undefined,
): Pick<BrowserNetworkProxyTarget, "protocol"> | Record<string, never> {
  const protocol = browserProxyTargetProtocolFromUrl(process?.url);
  return protocol === undefined ? {} : { protocol };
}

function browserProxyTargetProtocolFromUrl(url: string | undefined): BrowserNetworkProxyTarget["protocol"] | undefined {
  if (url === undefined) {
    return undefined;
  }

  try {
    return new URL(url).protocol === "https:" ? "https" : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Only registered listeners are live routing targets.
 *
 * Pending native allocations are published as `starting` before the process has
 * actually completed bind/register. Opening a logical router for that state can
 * keep the requested port occupied after the real listener fails to start.
 */
/** True for a wildcard/all-interfaces bind — the signature of an unhooked escaped server. */
function isWildcardBindAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase();
  return (
    normalized === "0.0.0.0" ||
    normalized === "*" ||
    normalized === "::" ||
    normalized === "[::]" ||
    normalized === ""
  );
}

/** Composes the tab-delimited, base64-per-field RESPAWN line the parent hook parses. */
function buildEscapedRespawnLine(
  oldPid: number,
  networkId: string,
  cwd: string,
  argv: readonly string[],
  env: readonly string[],
): string {
  const encode = (value: string): string => Buffer.from(value, "utf8").toString("base64");
  // networkId is the target scope: the executing hook refuses unless its own
  // scope matches, and the kill only fires if the victim pid is in this network.
  // Keep this field order in sync with pm_control_handle_respawn (native hook).
  return [
    "RESPAWN",
    String(oldPid),
    encode(networkId),
    encode(cwd),
    String(argv.length),
    ...argv.map(encode),
    String(env.length),
    ...env.map(encode),
  ].join("\t");
}

function isLiveListenRoute(route: LogicalPortRoute): boolean {
  return isListenRoute(route) && route.status === "running";
}

/** Sender reservations are not targets for host exposure or logical routers. */
function isListenRoute(route: LogicalPortRoute): boolean {
  return route.routeDirection === undefined || route.routeDirection === "listen";
}

function collectLogicalRouterPorts(
  routes: readonly LogicalPortRoute[],
  listeners: readonly ListeningPort[] = [],
  attachments: readonly TerminalAttachment[] = [],
  options: {
    readonly gatewayEnabled?: boolean;
    readonly globalNetworkEnabled?: boolean;
    readonly composeLogicalPorts?: readonly number[];
  } = {},
): readonly number[] {
  const ports = new Set<number>();
  const hostClientNetworkIds = collectHostClientAttachmentNetworkIds(attachments);
  const externallyCoveredPorts = collectExternallyCoveredLogicalRouterPorts(listeners);

  for (const route of routes) {
    /*
     * With the logical port gateway on, every attached network's live listen
     * routes get a localhost router so preload-stripped clients reach their
     * network by source attribution. Without it, only unscoped routes and
     * networks with a hookless host-side client open routers (legacy behavior).
     */
    const networkScopeQualifies =
      options.gatewayEnabled === true ||
      route.networkId === undefined ||
      hostClientNetworkIds.has(route.networkId);

    if (
      isLiveListenRoute(route) &&
      networkScopeQualifies &&
      isTcpPort(route.logicalPort) &&
      routeNeedsLogicalRouter(route) &&
      !externallyCoveredPorts.has(route.logicalPort)
    ) {
      ports.add(route.logicalPort);
    }
  }

  /*
   * Hooked global-scope dev servers bind on the deterministic global loopback
   * without always publishing a durable route row. Host clients still dial
   * localhost, so the gateway must own the matching localhost port and then
   * resolve to the global loopback listener.
   */
  if (options.gatewayEnabled === true && options.globalNetworkEnabled === true) {
    const globalLoopbackHost = loopbackAddressForNetwork(GLOBAL_LOGICAL_NETWORK_ID);
    for (const listener of listeners) {
      const listenerHost = normalizeEndpointHostKey(listener.localAddress);
      if (
        listener.protocol === "tcp" &&
        isTcpPort(listener.port) &&
        listenerHost === globalLoopbackHost &&
        !externallyCoveredPorts.has(listener.port)
      ) {
        ports.add(listener.port);
      }
    }
  }

  /*
   * Compose service containers publish on the per-network loopback (not the
   * localhost the client dials) and are not hook-tracked, so no live listen
   * route exists to key off. With the gateway on, still own the localhost
   * logical port so hookless/host clients reach their network's container by
   * source attribution — the same localhost -> per-network-loopback bridge that
   * hook-tracked servers get. Per-network resolution still fails closed for a
   * network that has no such compose service on the port.
   */
  if (options.gatewayEnabled === true) {
    for (const composePort of options.composeLogicalPorts ?? []) {
      if (isTcpPort(composePort) && !externallyCoveredPorts.has(composePort)) {
        ports.add(composePort);
      }
    }
  }

  return [...ports].sort((left, right) => left - right);
}

/**
 * Hookless host-side clients attached to a network still see localhost as their
 * default gateway. Opening routers for their networks makes that host namespace
 * behave like the selected logical network without requiring preload injection.
 */
function collectHostClientAttachmentNetworkIds(attachments: readonly TerminalAttachment[]): ReadonlySet<string> {
  return new Set(
    attachments
      .filter(isHooklessHostClientAttachment)
      .map((attachment) => attachment.networkId),
  );
}

function isHooklessHostClientAttachment(attachment: TerminalAttachment): boolean {
  return (
    attachment.status === "attached" &&
    (attachment.id.startsWith(PROCESS_TERMINAL_ATTACHMENT_ID_PREFIX) ||
      attachment.id.startsWith(VSCODE_WINDOW_PROCESS_ATTACHMENT_ID_PREFIX))
  );
}

/**
 * Opens a localhost compatibility router when the route's real endpoint is not
 * the host-visible localhost endpoint clients are dialing.
 */
function routeNeedsLogicalRouter(route: LogicalPortRoute): boolean {
  return route.actualPort !== route.logicalPort || !listenerCoversLogicalRouterHost(route.host);
}

/** True only when an OS listener occupies the localhost hosts used by logical routers. */
function listenerCoversLogicalRouterHost(listenerHost: string): boolean {
  return endpointHostMatches(listenerHost, "127.0.0.1") || endpointHostMatches(listenerHost, "::1");
}

function collectExternallyCoveredLogicalRouterPorts(listeners: readonly ListeningPort[]): ReadonlySet<number> {
  const coverageByPort = new Map<number, { ipv4: boolean; ipv6: boolean }>();

  for (const listener of listeners) {
    if (listener.protocol !== "tcp" || isPortManagerLogicalRouterListener(listener)) {
      continue;
    }

    const coverage = coverageByPort.get(listener.port) ?? { ipv4: false, ipv6: false };
    coverage.ipv4 ||= listenerCoversLogicalRouterHostFamily(listener.localAddress, "ipv4");
    coverage.ipv6 ||= listenerCoversLogicalRouterHostFamily(listener.localAddress, "ipv6");
    coverageByPort.set(listener.port, coverage);
  }

  return new Set(
    [...coverageByPort]
      .filter(([, coverage]) => coverage.ipv4 && coverage.ipv6)
      .map(([port]) => port),
  );
}

function listenerCoversLogicalRouterHostFamily(listenerHost: string, family: "ipv4" | "ipv6"): boolean {
  const rawHost = listenerHost.trim().toLowerCase();
  const normalizedHost = normalizeEndpointHostKey(listenerHost);

  if (normalizedHost === "*") {
    if (rawHost === "0.0.0.0") {
      return family === "ipv4";
    }
    if (rawHost === "::" || rawHost === "[::]") {
      return family === "ipv6";
    }
    return true;
  }

  return family === "ipv4" ? normalizedHost === "127.0.0.1" : normalizedHost === "::1";
}

/** Compares socket bind hosts while keeping generated network loopbacks distinct. */
function endpointHostMatches(listenerHost: string, routeHost: string): boolean {
  const normalizedListenerHost = normalizeEndpointHostKey(listenerHost);
  const normalizedRouteHost = normalizeEndpointHostKey(routeHost);

  if (normalizedListenerHost === "*" || normalizedRouteHost === "*") {
    return true;
  }

  if (isGeneratedLoopbackHost(normalizedRouteHost)) {
    return normalizedListenerHost === normalizedRouteHost;
  }

  if (
    (normalizedRouteHost === "127.0.0.1" && normalizedListenerHost === "::1") ||
    (normalizedRouteHost === "::1" && normalizedListenerHost === "127.0.0.1")
  ) {
    return true;
  }

  return normalizedListenerHost === normalizedRouteHost;
}

function normalizeEndpointHostKey(host: string): string {
  let trimmedHost = host.trim().toLowerCase();

  if (
    trimmedHost.length === 0 ||
    trimmedHost === "*" ||
    trimmedHost === "0.0.0.0" ||
    trimmedHost === "::" ||
    trimmedHost === "[::]"
  ) {
    return "*";
  }

  if (trimmedHost === "localhost") {
    return "127.0.0.1";
  }

  if (trimmedHost.startsWith("[") && trimmedHost.endsWith("]")) {
    trimmedHost = trimmedHost.slice(1, -1);
  }

  if (trimmedHost.startsWith("::ffff:")) {
    return trimmedHost.slice("::ffff:".length);
  }

  return trimmedHost;
}

function isGeneratedLoopbackHost(host: string): boolean {
  return /^127\.(?!0\.0\.1$)\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function collectBrowserProxyEndpoints(
  processes: readonly ManagedProcess[],
  networks: readonly LogicalNetwork[],
  useDnsAlias: boolean,
  processCommandTextByPid: ReadonlyMap<number, string> = new Map(),
): readonly BrowserNetworkProxyEndpoint[] {
  const endpoints = new Map<string, BrowserNetworkProxyEndpoint>();

  for (const process of processes) {
    const processCommandText = process.pid === undefined ? undefined : processCommandTextByPid.get(process.pid);
    if (!isBrowserProxyProcess(process, networks, processCommandText)) {
      continue;
    }

    const endpoint = buildBrowserProxyEndpoint(process, networks, useDnsAlias);
    endpoints.set(endpoint.id, endpoint);
  }

  return [...endpoints.values()];
}

function collectBrowserProxyRouteEndpoints(
  routes: readonly LogicalPortRoute[],
  networks: readonly LogicalNetwork[],
  useDnsAlias: boolean,
  processEndpoints: readonly BrowserNetworkProxyEndpoint[],
): readonly BrowserNetworkProxyEndpoint[] {
  const endpoints = new Map<string, BrowserNetworkProxyEndpoint>();
  const processEndpointIds = new Set(processEndpoints.map((endpoint) => endpoint.id));
  const networkIds = new Set(networks.map((network) => network.id));

  for (const route of routes) {
    if (
      route.networkId === undefined ||
      !networkIds.has(route.networkId) ||
      !isLiveListenRoute(route) ||
      !isTcpPort(route.logicalPort)
    ) {
      continue;
    }

    const endpointId = browserNetworkProxyEndpointId(route.networkId, route.logicalPort);
    if (processEndpointIds.has(endpointId) || endpoints.has(endpointId)) {
      continue;
    }

    // Every live TCP listener gets a sniffing proxy endpoint: TLS clients are
    // terminated with the browser certificate and proxied as HTTP, while raw TCP
    // clients are forwarded untouched. Because the listener demultiplexes by the
    // first byte, there is no need to classify the port as web vs raw ahead of
    // time — the classification heuristic broke exactly here for containerized
    // (Docker Compose) web services, which serve plain and reject HTTPS.
    endpoints.set(endpointId, buildBrowserProxyRouteEndpoint(route, route.networkId, networks, useDnsAlias));
  }

  return [...endpoints.values()];
}

function mergeBrowserProxyEndpoints(
  primary: readonly BrowserNetworkProxyEndpoint[],
  fallback: readonly BrowserNetworkProxyEndpoint[],
): BrowserNetworkProxyEndpoint[] {
  const endpoints = new Map<string, BrowserNetworkProxyEndpoint>();
  for (const endpoint of primary) {
    endpoints.set(endpoint.id, endpoint);
  }
  for (const endpoint of fallback) {
    if (!endpoints.has(endpoint.id)) {
      endpoints.set(endpoint.id, endpoint);
    }
  }

  return [...endpoints.values()];
}

function collectHostGatewayExposures(
  routes: readonly LogicalPortRoute[],
  networks: readonly LogicalNetwork[],
  browserProxyEndpoints: readonly BrowserNetworkProxyEndpoint[],
  composeAttachments: readonly ComposeAttachment[] = [],
): readonly HostPortExposure[] {
  const networkIds = new Set(networks.map((network) => network.id));
  const browserEndpointIds = new Set(browserProxyEndpoints.map((endpoint) => endpoint.id));
  const exposures = new Map<string, HostPortExposure>();

  for (const route of routes) {
    if (
      route.networkId === undefined ||
      !networkIds.has(route.networkId) ||
      !isLiveListenRoute(route) ||
      !isTcpPort(route.logicalPort)
    ) {
      continue;
    }

    if (browserEndpointIds.has(browserNetworkProxyEndpointId(route.networkId, route.logicalPort))) {
      continue;
    }

    const id = hostGatewayExposureId(route.networkId, route.logicalPort);
    exposures.set(id, {
      id,
      networkId: route.networkId,
      hostAddress: browserLoopbackAddressForNetwork(route.networkId),
      hostPort: route.logicalPort,
      targetAddress: route.host,
      // hostPort is the logical lookup key; targetPort is only the fallback
      // concrete listener when the daemon snapshot is briefly unavailable.
      targetPort: route.actualPort,
      protocol: "tcp",
      status: "active",
      createdAt: "host-gateway",
    });
  }

  for (const attachment of composeAttachments) {
    if (!isRoutableComposeAttachment(attachment) || !networkIds.has(attachment.networkId)) {
      continue;
    }

    for (const port of attachment.ports) {
      if (
        port.protocol !== "tcp" ||
        !isTcpPort(port.logicalPort) ||
        !isTcpPort(port.actualHostPort) ||
        browserEndpointIds.has(browserNetworkProxyEndpointId(attachment.networkId, port.logicalPort))
      ) {
        continue;
      }

      const id = hostGatewayExposureId(attachment.networkId, port.logicalPort);
      exposures.set(id, {
        id,
        networkId: attachment.networkId,
        hostAddress: browserLoopbackAddressForNetwork(attachment.networkId),
        hostPort: port.logicalPort,
        targetAddress: port.actualHostAddress,
        targetPort: port.actualHostPort,
        protocol: "tcp",
        status: "active",
        createdAt: "host-gateway",
      });
    }
  }

  return [...exposures.values()];
}

function dedupeHostGatewayExposures(exposures: readonly HostPortExposure[]): readonly HostPortExposure[] {
  const byId = new Map<string, HostPortExposure>();
  for (const exposure of exposures) {
    byId.set(exposure.id, exposure);
  }
  return [...byId.values()];
}

function collectGeneratedComposeOverrideExposures(
  networkId: string,
  overrideFile: string,
  logicalPort: number,
): readonly HostPortExposure[] {
  let contents: string;
  try {
    contents = syncFs.readFileSync(overrideFile, "utf8");
  } catch {
    return [];
  }

  const exposures: HostPortExposure[] = [];
  let serviceName = "";
  let logicalPortByContainerPort = new Map<number, number>();

  for (const line of contents.split(/\r?\n/)) {
    const serviceMatch = /^  '([^']+)':\s*$/.exec(line);
    if (serviceMatch !== null) {
      serviceName = serviceMatch[1] ?? "";
      logicalPortByContainerPort = new Map<number, number>();
      continue;
    }

    const labelMatch =
      /newdlops\.portmanager\.logical-port\.(\d+)\.tcp['"]?:\s*['"]?(\d+)['"]?/.exec(line);
    if (labelMatch !== null) {
      const containerPort = Number(labelMatch[1]);
      const serviceLogicalPort = Number(labelMatch[2]);
      if (isTcpPort(containerPort) && isTcpPort(serviceLogicalPort)) {
        logicalPortByContainerPort.set(containerPort, serviceLogicalPort);
      }
      continue;
    }

    const publishMatch = /^\s*-\s*'([^']+)'/.exec(line);
    if (publishMatch === null) {
      continue;
    }

    const published = parseGeneratedComposePublishedPort(publishMatch[1] ?? "");
    if (published === undefined) {
      continue;
    }

    const serviceLogicalPort = logicalPortByContainerPort.get(published.containerPort);
    if (serviceLogicalPort !== logicalPort) {
      continue;
    }

    exposures.push({
      id: `host-gateway-generated:${networkId}:${logicalPort}:${published.hostAddress}:${published.hostPort}:${serviceName}`,
      networkId,
      hostAddress: browserLoopbackAddressForNetwork(networkId),
      hostPort: logicalPort,
      targetAddress: published.hostAddress,
      targetPort: published.hostPort,
      protocol: "tcp",
      status: "active",
      createdAt: "host-gateway-generated",
    });
  }

  return exposures;
}

function parseGeneratedComposePublishedPort(
  value: string,
): { readonly hostAddress: string; readonly hostPort: number; readonly containerPort: number } | undefined {
  const match = /^([^:]+):(\d+):(\d+)\/tcp$/.exec(value.trim());
  if (match === null) {
    return undefined;
  }

  const hostAddress = match[1]?.trim() ?? "";
  const hostPort = Number(match[2]);
  const containerPort = Number(match[3]);
  if (hostAddress.length === 0 || !isTcpPort(hostPort) || !isTcpPort(containerPort)) {
    return undefined;
  }

  return { hostAddress, hostPort, containerPort };
}

function hostGatewayExposureId(networkId: string, logicalPort: number): string {
  return `host-gateway:${networkId}:${logicalPort}`;
}

function selectHostLocalGatewayRedirects(
  exposures: readonly HostPortExposure[],
  hostLocalGatewayPorts: ReadonlySet<number>,
  hostDefaultNetworkId: string | undefined,
  globalSamePortListenerPorts: ReadonlySet<number> = new Set(),
): readonly HostLocalGatewayRedirect[] {
  const exposuresByPort = new Map<number, HostPortExposure[]>();

  for (const exposure of exposures) {
    const existing = exposuresByPort.get(exposure.hostPort);
    if (existing === undefined) {
      exposuresByPort.set(exposure.hostPort, [exposure]);
    } else {
      existing.push(exposure);
    }
  }

  const redirects: HostLocalGatewayRedirect[] = [];
  for (const [hostPort, portExposures] of exposuresByPort) {
    if (!hostLocalGatewayPorts.has(hostPort) || globalSamePortListenerPorts.has(hostPort)) {
      continue;
    }

    const exposure = selectHostDefaultGatewayExposure(portExposures, hostDefaultNetworkId);
    if (exposure === undefined) {
      continue;
    }

    /*
     * Hookless host processes have no network identity. We route only connect
     * packets for known client protocol ports to an invisible network gateway.
     * Web/app listen ports are deliberately excluded so Port Manager cannot
     * occupy localhost before Django, Daphne, Vite, or similar servers bind.
     * The target is the hidden redirect alias, never the browser alias the
     * exposure row carries — pf reply translation breaks direct dials to the
     * rdr target coordinate.
     */
    redirects.push({
      port: hostPort,
      networkId: exposure.networkId,
      targetAddress: hostLocalGatewayLoopbackAddressForNetwork(exposure.networkId),
    });
  }

  return redirects.sort((left, right) => left.port - right.port || left.networkId.localeCompare(right.networkId));
}

/** Ports already owned by the reserved host-global loopback must bypass PF redirects. */
function collectGlobalSamePortListenerPorts(listeners: readonly ListeningPort[]): ReadonlySet<number> {
  const globalLoopbackHost = normalizeEndpointHostKey(loopbackAddressForNetwork(GLOBAL_LOGICAL_NETWORK_ID));

  return new Set(
    listeners
      .filter(
        (listener) =>
          listener.protocol === "tcp" &&
          isTcpPort(listener.port) &&
          normalizeEndpointHostKey(listener.localAddress) === globalLoopbackHost,
      )
      .map((listener) => listener.port),
  );
}

/**
 * Binds one sniffing listener on each hidden pf-redirect coordinate. Redirected
 * hookless clients believed they dialed 127.0.0.1, so rewrites present
 * localhost; raw protocols (databases, brokers) pass through untouched.
 */
function collectHostLocalGatewayRedirectEndpoints(
  redirects: readonly HostLocalGatewayRedirect[],
): readonly BrowserNetworkProxyEndpoint[] {
  return dedupeHostLocalGatewayRedirects(redirects).map((redirect) => ({
    id: `host-local-gateway:${redirect.networkId}:${redirect.port}`,
    networkId: redirect.networkId,
    logicalPort: redirect.port,
    listenHost: redirect.targetAddress,
    publicHost: "localhost",
    publicProtocol: localhostBrowserTlsProtocol(),
    listenPorts: [redirect.port],
  }));
}

function isBrowserProxyProcess(
  process: ManagedProcess,
  networks: readonly LogicalNetwork[],
  processCommandText?: string,
): process is ManagedProcess & {
  readonly networkId: string;
  readonly url: string;
} {
  if (
    process.status !== "running" ||
    process.networkId === undefined ||
    process.url === undefined ||
    !isTcpPort(process.requestedPort)
  ) {
    return false;
  }

  if (!networks.some((network) => network.id === process.networkId)) {
    return false;
  }

  return (
    process.source !== "detected" &&
    process.source !== "compose" &&
    process.source !== "allocated" &&
    isPublicWebEntrypointProcess(process, processCommandText)
  );
}

function isPublicWebEntrypointProcess(process: ManagedProcess, processCommandText = ""): boolean {
  const text = `${process.name} ${process.command} ${processCommandText} ${process.cwd} ${process.url ?? ""}`.toLowerCase();

  /*
   * DNS aliases are for the browser entrypoint, not every network-local API or
   * worker listener. Keep this as a positive classifier so backend ports remain
   * available through routing without taking browser cookie/DNS slots.
   */
  return isPublicWebEntrypointText(text);
}

function isPublicWebEntrypointText(text: string): boolean {
  const normalizedText = text.toLowerCase();

  return [
    /\bvite\b/,
    /\bnext\s+dev\b/,
    /\bnuxt\s+dev\b/,
    /\bstorybook\s+dev\b/,
    /\bwebpack-dev-server\b/,
    /\breact-scripts\s+start\b/,
    /\bvue-cli-service\s+serve\b/,
    /\bastro\s+dev\b/,
    /\bsvelte-kit\b/,
    /\bremix\s+vite:dev\b/,
    /\bdjango-admin\s+runserver\b/,
    /\bmanage\.py\s+runserver\b/,
    /\bdaphne\b/,
    /\buvicorn\b/,
    /\bgunicorn\b/,
  ].some((pattern) => pattern.test(normalizedText));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildBrowserProxyEndpoint(
  process: ManagedProcess & { readonly networkId: string },
  networks: readonly LogicalNetwork[],
  useDnsAlias: boolean,
): BrowserNetworkProxyEndpoint {
  const fallbackPort = browserNetworkProxyFallbackPort(process.requestedPort);
  const listenPorts =
    fallbackPort === process.requestedPort ? [process.requestedPort] : [process.requestedPort, fallbackPort];
  const publicHost = useDnsAlias ? browserPublicHostForNetwork(process.networkId, networks) : undefined;
  const publicProtocol = browserProxyPublicProtocol(networks, useDnsAlias);

  return {
    id: browserNetworkProxyEndpointId(process.networkId, process.requestedPort),
    networkId: process.networkId,
    logicalPort: process.requestedPort,
    listenHost: browserLoopbackAddressForNetwork(process.networkId),
    ...(publicHost === undefined
      ? {}
      : {
          publicHost,
          // Browser DNS aliases and hooked server binds occupy separate loopback bands.
          responseRewriteLoopbackHost: loopbackAddressForNetwork(process.networkId),
        }),
    publicProtocol,
    listenPorts,
  };
}

function buildBrowserProxyRouteEndpoint(
  route: LogicalPortRoute,
  networkId: string,
  networks: readonly LogicalNetwork[],
  useDnsAlias: boolean,
): BrowserNetworkProxyEndpoint {
  return buildBrowserProxyEndpointFor(networkId, route.logicalPort, networks, useDnsAlias);
}

function buildBrowserProxyEndpointFor(
  networkId: string,
  logicalPort: number,
  networks: readonly LogicalNetwork[],
  useDnsAlias: boolean,
): BrowserNetworkProxyEndpoint {
  const fallbackPort = browserNetworkProxyFallbackPort(logicalPort);
  const listenPorts = fallbackPort === logicalPort ? [logicalPort] : [logicalPort, fallbackPort];
  const publicHost = useDnsAlias ? browserPublicHostForNetwork(networkId, networks) : undefined;
  const publicProtocol = browserProxyPublicProtocol(networks, useDnsAlias);

  return {
    id: browserNetworkProxyEndpointId(networkId, logicalPort),
    networkId,
    logicalPort,
    listenHost: browserLoopbackAddressForNetwork(networkId),
    ...(publicHost === undefined
      ? {}
      : {
          publicHost,
          // Preserve the routed alias explicitly; it must not be inferred from listenHost.
          responseRewriteLoopbackHost: loopbackAddressForNetwork(networkId),
        }),
    publicProtocol,
    listenPorts,
  };
}

/**
 * Compose service ports live in attachments, not the route table, so they get a
 * sniffing browser endpoint here. The listener terminates TLS for HTTPS browsers
 * and forwards raw TCP for database wire protocols, so a single endpoint covers
 * every published compose port without classifying it as web vs raw.
 */
function collectBrowserProxyComposeEndpoints(
  composeAttachments: readonly ComposeAttachment[],
  networks: readonly LogicalNetwork[],
  useDnsAlias: boolean,
): readonly BrowserNetworkProxyEndpoint[] {
  const networkIds = new Set(networks.map((network) => network.id));
  const endpoints = new Map<string, BrowserNetworkProxyEndpoint>();

  for (const attachment of composeAttachments) {
    if (!isRoutableComposeAttachment(attachment) || !networkIds.has(attachment.networkId)) {
      continue;
    }

    for (const port of attachment.ports) {
      if (port.protocol !== "tcp" || !isTcpPort(port.logicalPort) || !isTcpPort(port.actualHostPort)) {
        continue;
      }

      const id = browserNetworkProxyEndpointId(attachment.networkId, port.logicalPort);
      if (endpoints.has(id)) {
        continue;
      }

      endpoints.set(id, buildBrowserProxyEndpointFor(attachment.networkId, port.logicalPort, networks, useDnsAlias));
    }
  }

  return [...endpoints.values()];
}

/** Endpoint id namespace for host exposure listeners served by the sniffing browser proxy. */
function browserProxyExposureEndpointId(exposureId: string): string {
  return `exposure:${exposureId}`;
}

/** True for host addresses the dev TLS certificate can legitimately terminate. */
function isLoopbackExposureHostAddress(hostAddress: string): boolean {
  const normalized = hostAddress.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

/**
 * Serves a loopback host exposure through the protocol-sniffing listener.
 *
 * The raw native forwarder answered a browser's TLS ClientHello with the
 * upstream's plaintext bytes, so `https://localhost:<port>` failed with
 * ERR_SSL_PROTOCOL_ERROR — and Chrome's HTTPS-First upgrade steers even plain
 * `localhost:<port>` entries onto that path. Non-loopback exposures keep the
 * raw forwarder because the dev certificate only covers localhost names.
 */
function buildHostExposureBrowserEndpoint(exposure: HostPortExposure): BrowserNetworkProxyEndpoint | undefined {
  if (
    exposure.protocol !== "tcp" ||
    !isLoopbackExposureHostAddress(exposure.hostAddress) ||
    !isTcpPort(exposure.hostPort) ||
    !isTcpPort(exposure.targetPort)
  ) {
    return undefined;
  }

  return {
    id: browserProxyExposureEndpointId(exposure.id),
    networkId: exposure.networkId,
    logicalPort: exposure.targetPort,
    listenHost: exposure.hostAddress,
    publicHost: "localhost",
    publicProtocol: localhostBrowserTlsProtocol(),
    listenPorts: [exposure.hostPort],
  };
}

/** HTTPS only when the current dev certificate actually covers the localhost name. */
function localhostBrowserTlsProtocol(): "http" | "https" {
  const state = readBrowserTlsCertificateState();
  const trusted =
    readCachedBrowserTlsTrustStatus(BROWSER_TLS_CA_CERT_PATH, BROWSER_TLS_SERVER_CERT_PATH).state === "trusted";
  return state.available && !state.expired && trusted && browserTlsStateCoversHostname(state, "localhost")
    ? "https"
    : "http";
}

/** Indexes compose published ports so the proxy can reach their docker-published host target. */
function buildBrowserProxyComposeTargetIndex(
  composeAttachments: readonly ComposeAttachment[],
): Map<string, BrowserNetworkProxyTarget> {
  const index = new Map<string, BrowserNetworkProxyTarget>();

  for (const attachment of composeAttachments) {
    if (!isRoutableComposeAttachment(attachment)) {
      continue;
    }

    for (const port of attachment.ports) {
      if (port.protocol !== "tcp" || !isTcpPort(port.logicalPort) || !isTcpPort(port.actualHostPort)) {
        continue;
      }

      const id = browserNetworkProxyEndpointId(attachment.networkId, port.logicalPort);
      if (index.has(id)) {
        continue;
      }

      index.set(id, {
        host: port.actualHostAddress.length > 0 ? port.actualHostAddress : "127.0.0.1",
        port: port.actualHostPort,
        protocol: "http",
      });
    }
  }

  return index;
}

function browserProxyPublicProtocol(
  networks: readonly LogicalNetwork[],
  useDnsAlias: boolean,
): BrowserNetworkProxyEndpoint["publicProtocol"] {
  if (!useDnsAlias) {
    return "http";
  }

  return isBrowserTlsCertificateConfigured(buildBrowserDnsRecords(networks)) ? "https" : "http";
}

function buildBrowserDnsRecords(networks: readonly LogicalNetwork[]): readonly NetworkDnsRecord[] {
  const hostnameCounts = new Map<string, number>();
  const hostnamesByNetworkId = new Map<string, string>();

  for (const network of networks) {
    const hostname = normalizeBrowserDnsHostname(network.name);
    if (hostname === undefined) {
      continue;
    }

    hostnamesByNetworkId.set(network.id, hostname);
    hostnameCounts.set(hostname, (hostnameCounts.get(hostname) ?? 0) + 1);
  }

  return networks
    .map((network) => {
      const hostname = hostnamesByNetworkId.get(network.id);
      if (hostname === undefined || hostnameCounts.get(hostname) !== 1) {
        return undefined;
      }

      return {
        networkId: network.id,
        networkName: network.name,
        hostname,
        secureHostname: browserSecureDnsHostname(hostname),
        address: browserLoopbackAddressForNetwork(network.id),
      };
    })
    .filter((record): record is NetworkDnsRecord => record !== undefined);
}

function browserSecureDnsHostname(hostname: string): string {
  return `${hostname}.${BROWSER_SECURE_DNS_SUFFIX}`;
}

function expandBrowserDnsServerRecords(records: readonly NetworkDnsRecord[]): readonly { readonly hostname: string; readonly address: string }[] {
  return records.flatMap((record) => [
    { hostname: record.hostname, address: record.address },
    { hostname: record.secureHostname, address: record.address },
  ]);
}

/** Encodes records in the daemon's syncBrowserDns wire format (comma-joined `hostname=ipv4`). */
function encodeBrowserDnsSyncRecords(records: readonly NetworkDnsRecord[]): string {
  return expandBrowserDnsServerRecords(records)
    .map((record) => `${record.hostname}=${record.address}`)
    .join(",");
}

/** A revision is part of DNS replacement identity: equal rows from an older document are not current. */
function browserDnsSyncSignature(records: string, revision?: string): string {
  return `${revision ?? "legacy"}\u0000${records}`;
}

function browserPublicHostForNetwork(networkId: string, networks: readonly LogicalNetwork[]): string | undefined {
  const records = buildBrowserDnsRecords(networks);
  const address = browserLoopbackAddressForNetwork(networkId);

  const record = records.find((item) => item.address === address);
  if (record === undefined) {
    return undefined;
  }

  if (
    isBrowserDnsResolverConfigured(record.hostname) ||
    (isBrowserDnsHostsEntryConfigured(record.hostname, record.address) &&
      isBrowserDnsOwnedHostsEntryCurrent(record.hostname, record.address))
  ) {
    return record.hostname;
  }

  if (isBrowserDnsResolverConfigured(BROWSER_SECURE_DNS_SUFFIX)) {
    return record.secureHostname;
  }

  /*
   * The DNS record is already the configured browser-facing name. If the local
   * resolver probe is stale or the alias was provided through another supported
   * path, keep generated links on the name instead of leaking the loopback IP.
   */
  return record.hostname;
}

interface StatValidatedTextCacheEntry {
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly content: string | undefined;
}

/** Contents of small system config files, revalidated by stat instead of rereading per tree render. */
const statValidatedTextCache = new Map<string, StatValidatedTextCacheEntry>();

function readTextFileWithStatCache(filePath: string): string | undefined {
  let stats: syncFs.Stats;
  try {
    stats = syncFs.statSync(filePath);
  } catch {
    statValidatedTextCache.set(filePath, { sizeBytes: -1, mtimeMs: -1, content: undefined });
    return undefined;
  }

  const cached = statValidatedTextCache.get(filePath);
  if (cached !== undefined && cached.sizeBytes === stats.size && cached.mtimeMs === stats.mtimeMs) {
    return cached.content;
  }

  try {
    const content = syncFs.readFileSync(filePath, "utf8");
    statValidatedTextCache.set(filePath, { sizeBytes: stats.size, mtimeMs: stats.mtimeMs, content });
    return content;
  } catch {
    statValidatedTextCache.set(filePath, { sizeBytes: stats.size, mtimeMs: stats.mtimeMs, content: undefined });
    return undefined;
  }
}

function isBrowserDnsResolverConfigured(hostname: string): boolean {
  if (process.platform !== "darwin") {
    return false;
  }

  const content = readTextFileWithStatCache(path.join("/etc/resolver", hostname));
  if (content === undefined) {
    return false;
  }

  return (
    /^nameserver[ \t]+127\.0\.0\.1$/m.test(content) &&
    new RegExp(`^port[ \\t]+${browserDnsPort()}$`, "m").test(content)
  );
}

function isBrowserDnsHostsEntryConfigured(hostname: string, address: string): boolean {
  if (process.platform !== "darwin") {
    return false;
  }

  const content = readTextFileWithStatCache("/etc/hosts");
  if (content === undefined) {
    return false;
  }

  return content.split(/\r?\n/).some((line) => {
    const [hostAddress, ...hostnames] = line.replace(/#.*/, "").trim().split(/\s+/);
    return hostAddress === address && hostnames.includes(hostname);
  });
}

/** Addresses of every /etc/hosts row that lists the hostname, owned block or not. */
function readBrowserDnsHostsAddresses(hostname: string): readonly string[] {
  const content = readTextFileWithStatCache("/etc/hosts");
  if (content === undefined) {
    return [];
  }

  return content.split(/\r?\n/).flatMap((line) => {
    const [hostAddress, ...hostnames] = line.replace(/#.*/, "").trim().split(/\s+/);
    return hostAddress !== undefined && hostAddress.length > 0 && hostnames.includes(hostname) ? [hostAddress] : [];
  });
}

/**
 * Treat stale entries inside Port Manager's owned hosts block as drift even when
 * another line happens to contain the desired hostname. macOS hosts lookup can
 * return the stale row first, which would bypass the browser proxy and expose
 * dev servers to alias Host headers such as `production1`.
 */
function isBrowserDnsOwnedHostsEntryCurrent(hostname: string, address: string): boolean {
  if (process.platform !== "darwin") {
    return false;
  }

  const ownedEntries = readBrowserDnsOwnedHostsEntries().filter((entry) => entry.hostname === hostname);
  return ownedEntries.length === 0 || ownedEntries.every((entry) => entry.address === address);
}

/** Reads only the Port Manager-owned hosts block, ignoring unrelated user rows. */
function readBrowserDnsOwnedHostsEntries(): readonly { readonly hostname: string; readonly address: string }[] {
  const content = readTextFileWithStatCache("/etc/hosts");
  if (content === undefined) {
    return [];
  }

  const entries: { hostname: string; address: string }[] = [];
  let inOwnedBlock = false;

  for (const line of content.split(/\r?\n/)) {
    const marker = line.trim();
    if (marker === BROWSER_DNS_HOSTS_BLOCK_BEGIN) {
      inOwnedBlock = true;
      continue;
    }
    if (marker === BROWSER_DNS_HOSTS_BLOCK_END) {
      inOwnedBlock = false;
      continue;
    }
    if (!inOwnedBlock) {
      continue;
    }

    const [entryAddress, ...hostnames] = line.replace(/#.*/, "").trim().split(/\s+/);
    if (entryAddress === undefined || entryAddress.length === 0) {
      continue;
    }

    for (const entryHostname of hostnames) {
      entries.push({ hostname: entryHostname, address: entryAddress });
    }
  }

  return entries;
}

/**
 * True once an administrator approved the Local DNS setup on this Mac. Every
 * approval writes the owned hosts block, the `.pm` resolver, and the dev TLS
 * material, and all of them survive a restart, unlike the lo0 aliases.
 */
function hasBrowserDnsSetupEvidence(): boolean {
  if (process.platform !== "darwin") {
    return false;
  }

  return (
    readBrowserDnsOwnedHostsEntries().length > 0 ||
    isBrowserDnsResolverConfigured(BROWSER_SECURE_DNS_SUFFIX) ||
    readBrowserTlsCertificateState().available
  );
}

/** Boot instant in epoch seconds; uptime counts from kern.boottime, so it is stable for one boot. */
function readBootTimeSeconds(): number {
  return Math.round(Date.now() / 1000 - os.uptime());
}

/**
 * True when the administrator prompt was cancelled (osascript error -128) or
 * left unanswered until the runner killed it, rather than when the setup failed.
 */
function isAdministratorPromptDeclined(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const failure = error as { readonly killed?: unknown; readonly message?: unknown; readonly stderr?: unknown };
  if (failure.killed === true) {
    return true;
  }
  const text = `${typeof failure.message === "string" ? failure.message : ""}\n${typeof failure.stderr === "string" ? failure.stderr : ""}`;
  return /\(-128\)|User cancell?ed/i.test(text);
}

/**
 * The install offer may judge only a fresh lo0 snapshot and a settled
 * Keychain verdict. Either one stale makes every alias look missing.
 */
function browserDnsOfferInputsFresh(): boolean {
  return (
    loopbackAliasCacheIsFresh() &&
    readCachedBrowserTlsTrustStatus(BROWSER_TLS_CA_CERT_PATH, BROWSER_TLS_SERVER_CERT_PATH).state !== "checking"
  );
}

/** Names the layer that actually failed instead of calling every gap a one-time setup. */
function buildBrowserDnsInstallOfferMessage(status: BrowserDnsResolverStatus, previouslyConfigured: boolean): string {
  if (!status.dnsRunning) {
    return "Port Manager browser aliases are not ready because Local DNS is stopped or setup is incomplete.";
  }
  if (!previouslyConfigured) {
    return "Port Manager browser aliases need one-time macOS DNS and dev TLS setup.";
  }

  const incomplete = status.records.filter((record) => !record.configured);
  const exampleOf = (records: readonly { readonly hostname: string }[]): string =>
    records[0] === undefined ? "" : ` such as "${records[0].hostname}"`;
  // A name that does not resolve is the deeper failure, and a new network
  // lacks its lo0 alias too, so missing rows are reported before aliases.
  const unresolvable = incomplete.filter((record) => !record.hostsConfigured || !record.resolverConfigured);
  if (unresolvable.length > 0) {
    return `Browser aliases${exampleOf(unresolvable)} are missing from /etc/hosts or /etc/resolver, so their names do not resolve until Local DNS is repaired.`;
  }
  const removedAliases = incomplete.filter((record) => !record.loopbackAliasConfigured);
  if (removedAliases.length > 0) {
    return `macOS removed Port Manager loopback aliases, as it does at every restart, so browser aliases${exampleOf(removedAliases)} cannot connect until Local DNS is repaired.`;
  }
  return `The dev TLS certificate for browser aliases${exampleOf(incomplete)} needs repair: ${incomplete[0]?.tlsStatusDetail ?? "it is not trusted"}.`;
}

interface LoopbackAliasCacheState {
  readonly readAtMs: number;
  readonly addresses: ReadonlySet<string>;
}

let loopbackAliasCache: LoopbackAliasCacheState | undefined;
let loopbackAliasCacheRefreshInFlight: Promise<LoopbackAliasCacheState> | undefined;
const EMPTY_LOOPBACK_ALIAS_ADDRESSES: ReadonlySet<string> = new Set<string>();

/** Collects every inet address on lo0 so one spawn answers all alias checks. */
function parseLoopbackAliasAddresses(output: string): ReadonlySet<string> {
  const addresses = new Set<string>();
  for (const match of output.matchAll(/inet[ \t]+(\d+\.\d+\.\d+\.\d+)/g)) {
    addresses.add(match[1]);
  }

  return addresses;
}

/** Alias additions and removals must be visible before the TTL elapses. */
function invalidateLoopbackAliasCache(): void {
  loopbackAliasCache = undefined;
}

/** True while the cached lo0 snapshot is safe to serve without another probe. */
function loopbackAliasCacheIsFresh(nowMs = Date.now()): boolean {
  return loopbackAliasCache !== undefined && nowMs - loopbackAliasCache.readAtMs < LOOPBACK_ALIAS_CACHE_TTL_MS;
}

/** Returns the last lo0 snapshot immediately; callers schedule refresh separately. */
function readCachedLoopbackAliasAddresses(): ReadonlySet<string> {
  return loopbackAliasCache?.addresses ?? EMPTY_LOOPBACK_ALIAS_ADDRESSES;
}

/** Async variant used by activation and sync paths so the event loop never blocks on ifconfig. */
async function readLoopbackAliasAddresses(): Promise<ReadonlySet<string>> {
  const cache = loopbackAliasCache;
  if (cache !== undefined && loopbackAliasCacheIsFresh()) {
    return cache.addresses;
  }

  if (loopbackAliasCacheRefreshInFlight !== undefined) {
    return (await loopbackAliasCacheRefreshInFlight).addresses;
  }

  loopbackAliasCacheRefreshInFlight = execFileAsync("ifconfig", ["lo0"], { timeout: 1000 })
    .then(({ stdout }) => {
      const next: LoopbackAliasCacheState = {
        readAtMs: Date.now(),
        addresses: parseLoopbackAliasAddresses(String(stdout)),
      };
      loopbackAliasCache = next;
      return next;
    })
    .catch(() => {
      // A failed probe is not evidence that aliases vanished. Keep the last good
      // snapshot (throttled for one TTL), but never publish an empty set as a
      // fresh reading: that made every alias look missing for five seconds and
      // opened administrator prompts although nothing had changed.
      if (cache === undefined) {
        return { readAtMs: 0, addresses: EMPTY_LOOPBACK_ALIAS_ADDRESSES };
      }
      const next: LoopbackAliasCacheState = { readAtMs: Date.now(), addresses: cache.addresses };
      loopbackAliasCache = next;
      return next;
    })
    .finally(() => {
      loopbackAliasCacheRefreshInFlight = undefined;
    });

  return (await loopbackAliasCacheRefreshInFlight).addresses;
}

/**
 * Fresh lo0 read for decisions that may open an administrator prompt. Unlike
 * readLoopbackAliasAddresses it bypasses the TTL, retries once with a longer
 * budget (ifconfig can exceed one second while the machine is loaded), and
 * reports a failed probe as `undefined` so callers can treat it as unknown.
 */
async function probeLoopbackAliasAddresses(): Promise<ReadonlySet<string> | undefined> {
  if (process.platform !== "darwin") {
    return undefined;
  }

  for (const timeout of [2_000, 5_000]) {
    try {
      const { stdout } = await execFileAsync("ifconfig", ["lo0"], { timeout });
      const addresses = parseLoopbackAliasAddresses(String(stdout));
      loopbackAliasCache = { readAtMs: Date.now(), addresses };
      return addresses;
    } catch {
      // Retry once; a second failure leaves the answer unknown.
    }
  }

  return undefined;
}

/** Non-default 127.x.x.x hosts must exist on macOS lo0 before local binds work. */
function isLoopbackAddressAliasConfigured(address: string): boolean {
  if (process.platform !== "darwin") {
    return true;
  }

  return readCachedLoopbackAliasAddresses().has(address);
}

function isNonDefaultLoopbackIpv4Address(host: string): boolean {
  const parts = host.trim().split(".");
  if (parts.length !== 4 || parts[0] !== "127" || host === "127.0.0.1") {
    return false;
  }

  return parts.every((part) => {
    if (!/^\d+$/.test(part)) {
      return false;
    }
    const value = Number.parseInt(part, 10);
    return value >= 0 && value <= 255;
  });
}

/** Awaitable alias check used by paths that run during activation or background syncs. */
async function isLoopbackAddressAliasConfiguredAsync(address: string): Promise<boolean> {
  if (process.platform !== "darwin") {
    return true;
  }

  return (await readLoopbackAliasAddresses()).has(address);
}

/** Next allowed non-interactive alias setup attempt per address. */
const loopbackAliasSetupBackoffUntilMsByAddress = new Map<string, number>();

/** Runs the sudo-less alias setup, remembering failures so background syncs stop respawning shells. */
async function runNonInteractiveLoopbackAliasSetup(address: string): Promise<void> {
  const backoffUntilMs = loopbackAliasSetupBackoffUntilMsByAddress.get(address);
  if (backoffUntilMs !== undefined && Date.now() < backoffUntilMs) {
    throw new Error(`Loopback alias setup for ${address} is backing off after a recent failure.`);
  }

  try {
    await execFileAsync("/bin/sh", ["-c", buildNonInteractiveLoopbackAliasSetupCommand(address)], {
      timeout: 5_000,
      maxBuffer: 128 * 1024,
    });
    loopbackAliasSetupBackoffUntilMsByAddress.delete(address);
  } catch (error) {
    loopbackAliasSetupBackoffUntilMsByAddress.set(address, Date.now() + LOOPBACK_ALIAS_SETUP_RETRY_BACKOFF_MS);
    throw error;
  } finally {
    invalidateLoopbackAliasCache();
  }
}

/**
 * True when a window without an explicit terminal binding should still inherit
 * the reserved global network instead of a network-less localhost identity.
 */
function shouldUseGlobalNetworkTerminalEnvironment(settings: PortManagerSettings): boolean {
  return (
    settings.logicalPortGateway &&
    settings.globalNetwork &&
    shouldInjectTerminalHook(settings) &&
    usesLoopbackAddressOnlyRouting(settings)
  );
}

/**
 * Ensures terminal hook routing can bind actual high ports on the network's
 * dedicated loopback host without any privilege prompt. Interactive flows go
 * through the service's consolidated setup so one admin approval prepares
 * every network instead of prompting per attach.
 */
async function ensureLoopbackAddressRoutingHostReady(
  address: string,
  mode: "auto" | "loopback" | "high-port",
): Promise<void> {
  if (await isLoopbackAddressAliasConfiguredAsync(address)) {
    return;
  }

  try {
    await runNonInteractiveLoopbackAliasSetup(address);
  } catch (error) {
    throw new Error(loopbackAddressRoutingFailureMessage(mode, "VS Code terminal default not applied."), {
      cause: error,
    });
  }

  if (!(await isLoopbackAddressAliasConfiguredAsync(address))) {
    throw new Error(loopbackAddressRoutingFailureMessage(mode, "VS Code terminal default not applied."));
  }
}

/** Emits idempotent alias-add lines for every address in one privileged script. */
function buildLoopbackAliasSetupScript(addresses: readonly string[]): string {
  const lines = ["#!/bin/sh", "set -eu"];
  for (const address of addresses) {
    const quotedAddress = shellQuote(address);
    const aliasPattern = shellQuote(`inet[[:space:]]+${address}([[:space:]]|$)`);
    lines.push(
      `if ! ifconfig lo0 2>/dev/null | grep -E ${aliasPattern} >/dev/null 2>&1; then`,
      `  ifconfig lo0 alias ${quotedAddress} 255.255.255.255`,
      "fi",
    );
  }

  return lines.join("\n");
}

function buildNonInteractiveLoopbackAliasSetupCommand(address: string): string {
  const quotedAddress = shellQuote(address);
  return [
    `ifconfig lo0 alias ${quotedAddress} 255.255.255.255 >/dev/null 2>&1`,
    `sudo -n ifconfig lo0 alias ${quotedAddress} 255.255.255.255 >/dev/null 2>&1`,
  ].join(" || ");
}

function loopbackAddressRoutingFailureMessage(
  mode: "auto" | "loopback" | "high-port",
  suffix: string,
): string {
  const prefix =
    mode === "high-port"
      ? "Port Manager high-port loopback IP routing unavailable"
      : "Port Manager loopback IP routing unavailable";

  return `${prefix}; ${suffix}`;
}

/**
 * Browser DNS aliases return non-default 127.x.x.x addresses. On macOS those
 * addresses must exist on lo0 before the browser isolation proxy can bind them.
 */
function isBrowserDnsLoopbackAliasConfigured(address: string): boolean {
  return isLoopbackAddressAliasConfigured(address);
}

function readBrowserTlsCredentials(): BrowserNetworkProxyTlsCredentials | undefined {
  try {
    return {
      key: syncFs.readFileSync(BROWSER_TLS_SERVER_KEY_PATH),
      cert: syncFs.readFileSync(BROWSER_TLS_SERVER_CERT_PATH),
    };
  } catch {
    return undefined;
  }
}

async function ensureBrowserTlsCertificateTrustedForCurrentUser(): Promise<void> {
  if (process.platform !== "darwin" || !syncFs.existsSync(BROWSER_TLS_CA_CERT_PATH)) {
    return;
  }

  invalidateBrowserTlsTrustStatus();
  let trustStatus = await refreshBrowserTlsTrustStatus(BROWSER_TLS_CA_CERT_PATH, BROWSER_TLS_SERVER_CERT_PATH);
  // The privileged setup normally registers System.keychain trust. Avoid a
  // redundant login-keychain mutation (and locked-keychain failure) when that
  // system trust already validates the real leaf.
  if (trustStatus.state === "trusted") {
    return;
  }

  const homeDirectory = resolveCurrentUserHomeDirectory();
  if (homeDirectory === undefined) {
    throw new Error(trustStatus.detail ?? "Cannot locate the current user's login keychain.");
  }

  const keychainPath = [
    path.join(homeDirectory, "Library/Keychains/login.keychain-db"),
    path.join(homeDirectory, "Library/Keychains/login.keychain"),
  ].find((candidatePath) => syncFs.existsSync(candidatePath));
  if (keychainPath === undefined) {
    throw new Error(trustStatus.detail ?? "Cannot locate the current user's login keychain.");
  }

  try {
    // login.keychain belongs to the user trust domain; `-d` would incorrectly
    // target admin trust settings and is a common clean-machine failure.
    await execFileAsync(
      "/usr/bin/security",
      ["add-trusted-cert", "-r", "trustRoot", "-k", keychainPath, BROWSER_TLS_CA_CERT_PATH],
      { timeout: 30_000, maxBuffer: 256 * 1024 },
    );
  } catch (error) {
    const output = trustRegistrationErrorText(error);
    if (!/already exists/i.test(output)) {
      throw new Error("Port Manager browser TLS CA trust registration failed.", { cause: error });
    }
  }

  invalidateBrowserTlsTrustStatus();
  trustStatus = await refreshBrowserTlsTrustStatus(BROWSER_TLS_CA_CERT_PATH, BROWSER_TLS_SERVER_CERT_PATH);
  if (trustStatus.state !== "trusted") {
    throw new Error(trustStatus.detail ?? "Port Manager browser TLS CA is not trusted by macOS Keychain.");
  }
}

function trustRegistrationErrorText(error: unknown): string {
  if (typeof error !== "object" || error === null) {
    return String(error);
  }

  const record = error as { readonly stdout?: unknown; readonly stderr?: unknown; readonly message?: unknown };
  return [record.stderr, record.stdout, record.message]
    .filter((value): value is string => typeof value === "string")
    .join("\n");
}

export interface BrowserTlsCertificateState {
  /** True when the leaf, readable private key, marker, and parsed expiry are valid. */
  readonly available: boolean;
  /** Hostnames covered by the current leaf certificate's marker file. */
  readonly markerHostnames: ReadonlySet<string>;
  /** Leaf certificate expiry instant when the PEM parses. */
  readonly validToMs?: number;
  /** True when the leaf certificate is past its expiry. */
  readonly expired: boolean;
  /** True when the leaf certificate expires inside the renewal window. */
  readonly expiresSoon: boolean;
  /** Specific material failure used instead of the misleading generic "not installed" state. */
  readonly errorDetail?: string;
  /** Parsed leaf used to prove SAN/CN coverage instead of trusting the marker file. */
  readonly certificate?: X509Certificate;
}

interface ParsedBrowserTlsLeaf {
  readonly pem: string;
  readonly certificate?: X509Certificate;
  readonly validToMs?: number;
}

let parsedBrowserTlsLeafCache: ParsedBrowserTlsLeaf | undefined;

/** Parses the real leaf once per content for expiry and hostname checks. */
function readParsedBrowserTlsLeaf(pem: string): ParsedBrowserTlsLeaf {
  if (parsedBrowserTlsLeafCache?.pem === pem) {
    return parsedBrowserTlsLeafCache;
  }

  const { certificate, validToMs } = parseBrowserTlsCertificate(pem);

  parsedBrowserTlsLeafCache = {
    pem,
    ...(certificate === undefined ? {} : { certificate }),
    ...(validToMs === undefined ? {} : { validToMs }),
  };
  return parsedBrowserTlsLeafCache;
}

/**
 * Reads the current dev TLS material state: which hostnames the leaf covers
 * and whether it is expired or inside the renewal window. All reads go through
 * the stat-validated cache, so status/tree renders stay spawn- and parse-free
 * until the certificate files actually change.
 */
function readBrowserTlsCertificateState(nowMs = Date.now()): BrowserTlsCertificateState {
  const certPem = readTextFileWithStatCache(BROWSER_TLS_SERVER_CERT_PATH);
  const markerText = readTextFileWithStatCache(BROWSER_TLS_HOSTNAMES_MARKER_PATH);
  let keyReadable = false;
  try {
    syncFs.readFileSync(BROWSER_TLS_SERVER_KEY_PATH);
    keyReadable = true;
  } catch {
    keyReadable = false;
  }

  if (certPem === undefined || markerText === undefined || !keyReadable) {
    const keyExists = syncFs.existsSync(BROWSER_TLS_SERVER_KEY_PATH);
    return {
      available: false,
      markerHostnames: new Set(),
      expired: false,
      expiresSoon: false,
      errorDetail: keyExists && !keyReadable
        ? "TLS private key exists but is not readable by this user."
        : "TLS certificate material is not installed.",
    };
  }

  const markerHostnames = new Set(
    markerText
      .split(/\r?\n/)
      .map((line) => normalizeBrowserTlsHostname(line))
      .filter((hostname): hostname is string => hostname !== undefined),
  );
  const parsedLeaf = readParsedBrowserTlsLeaf(certPem);
  if (parsedLeaf.certificate === undefined || parsedLeaf.validToMs === undefined) {
    return {
      available: false,
      markerHostnames,
      expired: false,
      expiresSoon: false,
      errorDetail: "TLS certificate is unreadable or invalid.",
    };
  }
  const expired = nowMs >= parsedLeaf.validToMs;
  const expiresSoon = !expired && parsedLeaf.validToMs - nowMs < BROWSER_TLS_RENEW_WINDOW_MS;

  return {
    available: true,
    markerHostnames,
    validToMs: parsedLeaf.validToMs,
    expired,
    expiresSoon,
    certificate: parsedLeaf.certificate,
  };
}

/** Marker coverage is advisory; this checks the actual signed leaf hostname. */
function browserTlsStateCoversHostname(state: BrowserTlsCertificateState, hostname: string): boolean {
  if (!state.markerHostnames.has(hostname) || state.certificate === undefined) {
    return false;
  }
  return browserTlsCertificateCoversHostname(state.certificate, hostname);
}

/** True when this record's alias hostnames are all covered by the leaf certificate. */
function browserTlsStateCoversRecord(
  state: BrowserTlsCertificateState,
  record: { readonly hostname: string; readonly secureHostname?: string },
): boolean {
  if (!state.available) {
    return false;
  }

  for (const candidate of [record.hostname, record.secureHostname]) {
    const hostname = candidate === undefined ? undefined : normalizeBrowserTlsHostname(candidate);
    if (hostname !== undefined && !browserTlsStateCoversHostname(state, hostname)) {
      return false;
    }
  }

  return true;
}

/** Human-readable renewal detail shown next to per-network TLS status rows. */
function buildBrowserTlsStatusDetail(
  state: BrowserTlsCertificateState,
  covered: boolean,
  trust: BrowserTlsTrustStatus,
  nowMs = Date.now(),
): string {
  if (!state.available) {
    return state.errorDetail ?? "TLS not installed";
  }
  if (!covered) {
    return "TLS certificate missing this alias";
  }
  if (state.expired) {
    return `TLS expired ${formatWholeDays(nowMs - (state.validToMs ?? nowMs))} ago`;
  }
  if (state.expiresSoon) {
    return `TLS expires in ${formatWholeDays((state.validToMs ?? nowMs) - nowMs)}`;
  }

  if (trust.state === "checking") {
    return "TLS trust checking";
  }
  if (trust.state === "untrusted") {
    return trust.detail ?? "TLS CA is not trusted by macOS Keychain";
  }

  return "TLS ok";
}

function formatWholeDays(durationMs: number): string {
  const days = Math.max(0, Math.floor(durationMs / (24 * 60 * 60 * 1000)));
  return days === 1 ? "1 day" : `${days} days`;
}

function isBrowserTlsCertificateConfigured(
  records: readonly { readonly hostname: string; readonly secureHostname?: string }[],
): boolean {
  const state = readBrowserTlsCertificateState();
  if (!state.available || state.expired) {
    return false;
  }
  if (
    readCachedBrowserTlsTrustStatus(BROWSER_TLS_CA_CERT_PATH, BROWSER_TLS_SERVER_CERT_PATH).state !== "trusted"
  ) {
    return false;
  }

  const expectedHostnames = buildBrowserTlsHostnames(records);
  if (expectedHostnames.length === 0) {
    return false;
  }

  return expectedHostnames.every((hostname) => browserTlsStateCoversHostname(state, hostname));
}

function buildBrowserTlsHostnames(
  records: readonly { readonly hostname: string; readonly secureHostname?: string }[],
): readonly string[] {
  const hostnames = new Set<string>();
  hostnames.add("localhost");

  for (const record of records) {
    const hostname = normalizeBrowserTlsHostname(record.hostname);
    if (hostname !== undefined) {
      hostnames.add(hostname);
    }

    const secureHostname =
      record.secureHostname === undefined ? undefined : normalizeBrowserTlsHostname(record.secureHostname);
    if (secureHostname !== undefined) {
      hostnames.add(secureHostname);
    }
  }

  return [...hostnames].sort();
}

function normalizeBrowserTlsHostname(hostname: string): string | undefined {
  const normalized = hostname.trim().toLowerCase().replace(/^\[(.*)]$/, "$1");
  if (normalized.length === 0 || normalized.includes(":") || normalized.includes("/")) {
    return undefined;
  }

  return normalized;
}

/** Best-effort noninteractive preparation for browser-facing loopback aliases. */
async function ensureBrowserDnsLoopbackAliasesReady(
  records: readonly { readonly address: string }[],
): Promise<void> {
  if (process.platform !== "darwin" || records.length === 0) {
    return;
  }

  const configuredAddresses = await readLoopbackAliasAddresses();
  const uniqueAddresses = [...new Set(records.map((record) => record.address))];

  await Promise.all(
    uniqueAddresses.map(async (address) => {
      if (configuredAddresses.has(address)) {
        return;
      }

      await runNonInteractiveLoopbackAliasSetup(address);
    }),
  );
}

function normalizeBrowserProxyTargetHost(host: string): string {
  if (host === "0.0.0.0" || host === "*" || host === "") {
    return "127.0.0.1";
  }

  if (host === "::" || host === "[::]") {
    return "::1";
  }

  return host;
}

function buildBrowserDnsResolverStatus(
  records: readonly {
    readonly networkId: string;
    readonly networkName: string;
    readonly hostname: string;
    readonly secureHostname: string;
    readonly address: string;
  }[],
  dnsPort: number,
  dnsRunning: boolean,
  processes: readonly ManagedProcess[],
  routes: readonly LogicalPortRoute[],
  networks: readonly LogicalNetwork[],
  browserNetworkProxy: BrowserNetworkProxyManager,
): BrowserDnsResolverStatus {
  const supported = process.platform === "darwin";
  const nowMs = Date.now();
  const tlsState = readBrowserTlsCertificateState(nowMs);
  const tlsTrust = readCachedBrowserTlsTrustStatus(BROWSER_TLS_CA_CERT_PATH, BROWSER_TLS_SERVER_CERT_PATH, nowMs);
  const recordStatuses = records.map((record) => {
    const resolverConfigured =
      supported &&
      isBrowserDnsResolverConfigured(record.hostname) &&
      isBrowserDnsResolverConfigured(BROWSER_SECURE_DNS_SUFFIX);
    const loopbackAliasConfigured = supported && isBrowserDnsLoopbackAliasConfigured(record.address);
    const hostsConfigured =
      supported &&
      isBrowserDnsHostsEntryConfigured(record.hostname, record.address) &&
      isBrowserDnsOwnedHostsEntryCurrent(record.hostname, record.address);
    /*
     * TLS state is judged per alias: an expired leaf or a hostname absent from
     * the certificate makes only the affected rows repairable instead of
     * collapsing every network into one global boolean.
     */
    const tlsCoversRecord = supported && browserTlsStateCoversRecord(tlsState, record);
    const tlsConfigured = tlsCoversRecord && !tlsState.expired && tlsTrust.state === "trusted";
    const tlsStale =
      supported &&
      ((tlsState.available && (tlsState.expired || tlsState.expiresSoon || !tlsCoversRecord)) ||
        tlsTrust.state === "untrusted");
    const aliasRoutes = buildBrowserDnsAliasRouteStatus(record, processes, routes, networks, browserNetworkProxy);

    return {
      ...record,
      configured: resolverConfigured && loopbackAliasConfigured && hostsConfigured && tlsConfigured,
      resolverConfigured,
      loopbackAliasConfigured,
      hostsConfigured,
      tlsConfigured,
      tlsStale,
      ...(supported ? { tlsStatusDetail: buildBrowserTlsStatusDetail(tlsState, tlsCoversRecord, tlsTrust, nowMs) } : {}),
      routes: aliasRoutes,
    };
  });

  return {
    supported,
    dnsRunning,
    dnsPort,
    records: recordStatuses,
    installedCount: recordStatuses.filter((record) => record.configured).length,
    missingCount: recordStatuses.filter((record) => !record.configured).length,
    tlsStaleCount: recordStatuses.filter((record) => record.tlsStale).length,
    tlsTrustState: tlsTrust.state,
    ...(tlsTrust.detail === undefined ? {} : { tlsTrustDetail: tlsTrust.detail }),
    ...(tlsState.validToMs === undefined ? {} : { tlsValidTo: new Date(tlsState.validToMs).toISOString() }),
  };
}

function buildBrowserDnsAliasRouteStatus(
  record: {
    readonly networkId: string;
    readonly hostname: string;
    readonly secureHostname: string;
    readonly address: string;
  },
  processes: readonly ManagedProcess[],
  routes: readonly LogicalPortRoute[],
  networks: readonly LogicalNetwork[],
  browserNetworkProxy: BrowserNetworkProxyManager,
): BrowserDnsResolverStatus["records"][number]["routes"] {
  return processes
    .filter((process): process is ManagedProcess & { readonly networkId: string; readonly url: string } =>
      process.networkId === record.networkId && isBrowserProxyProcess(process, networks),
    )
    .map((process) => {
      const endpoint = buildBrowserProxyEndpoint(process, networks, true);
      const activeEndpoint = browserNetworkProxy.get(record.networkId, process.requestedPort);
      const proxyPort = activeEndpoint?.listenPort ?? endpoint.listenPorts[0] ?? process.requestedPort;
      const route = findMatchingRoute(routes, record.networkId, process.requestedPort);
      const publicUrl = formatBrowserNetworkProxyUrl({
        ...endpoint,
        listenPort: proxyPort,
      });

      return {
        url: publicUrl,
        logicalPort: process.requestedPort,
        proxyHost: endpoint.listenHost,
        proxyPort,
        proxyActive: activeEndpoint !== undefined,
        ...(route === undefined ? {} : { upstreamHost: route.host, upstreamPort: route.actualPort }),
        processName: process.name,
      };
    })
    .sort((left, right) => left.logicalPort - right.logicalPort || left.processName.localeCompare(right.processName));
}

function buildBrowserDnsResolverSetupScript(
  records: readonly {
    readonly hostname: string;
    readonly secureHostname: string;
    readonly address: string;
  }[],
  dnsPort: number,
  options: { readonly forceTlsRenewal?: boolean; readonly additionalLoopbackAddresses?: readonly string[] } = {},
): string {
  const uniqueRecords = [...new Map(records.map((record) => [record.hostname, record])).values()];
  const lines = [
    "#!/bin/sh",
    "set -eu",
    "mkdir -p /etc/resolver",
  ];

  /*
   * Terminal-band loopback aliases ride along so a single admin approval also
   * prepares terminal routing for every network, not only browser aliases.
   */
  const recordAddresses = new Set(uniqueRecords.map((record) => record.address));
  for (const address of options.additionalLoopbackAddresses ?? []) {
    if (recordAddresses.has(address)) {
      continue;
    }

    lines.push(
      `if ! ifconfig lo0 2>/dev/null | grep -E ${shellQuote(`inet[[:space:]]+${address}([[:space:]]|$)`)} >/dev/null 2>&1; then`,
      `  ifconfig lo0 alias ${shellQuote(address)} 255.255.255.255`,
      "fi",
    );
  }

  for (const record of uniqueRecords) {
    lines.push(
      `if ! ifconfig lo0 2>/dev/null | grep -E ${shellQuote(`inet[[:space:]]+${record.address}([[:space:]]|$)`)} >/dev/null 2>&1; then`,
      `  ifconfig lo0 alias ${shellQuote(record.address)} 255.255.255.255`,
      "fi",
      `cat > ${shellQuote(path.join("/etc/resolver", record.hostname))} <<'PORTMANAGER_RESOLVER'`,
      "# Port Manager browser DNS resolver",
      `# ${record.hostname} -> ${record.address}`,
      "nameserver 127.0.0.1",
      `port ${dnsPort}`,
      "timeout 1",
      "PORTMANAGER_RESOLVER",
      // `cat >` keeps an existing file's mode; drift checks run as the user and
      // would report an unreadable resolver as missing after every approval.
      `chmod 644 ${shellQuote(path.join("/etc/resolver", record.hostname))}`,
    );
  }
  if (uniqueRecords.length > 0) {
    lines.push(
      `cat > ${shellQuote(path.join("/etc/resolver", BROWSER_SECURE_DNS_SUFFIX))} <<'PORTMANAGER_RESOLVER'`,
      "# Port Manager browser DNS resolver",
      `# *.${BROWSER_SECURE_DNS_SUFFIX} -> Port Manager browser DNS`,
      "nameserver 127.0.0.1",
      `port ${dnsPort}`,
      "timeout 1",
      "PORTMANAGER_RESOLVER",
      `chmod 644 ${shellQuote(path.join("/etc/resolver", BROWSER_SECURE_DNS_SUFFIX))}`,
    );
  }
  appendLegacyBrowserDnsResolverCleanupLines(lines);

  appendBrowserDnsHostsInstallLines(lines, uniqueRecords);
  appendBrowserTlsCertificateInstallLines(lines, uniqueRecords, options);
  lines.push("dscacheutil -flushcache >/dev/null 2>&1 || true");
  lines.push("killall -HUP mDNSResponder >/dev/null 2>&1 || true");
  return `${lines.join("\n")}\n`;
}

/** Formats network names for prompt text: `"A", "B", "C" and 2 more`. */
function formatNetworkNameList(names: readonly string[], maxNames = 4): string {
  const uniqueNames = [...new Set(names.filter((name) => name.trim().length > 0))];
  if (uniqueNames.length === 0) {
    return "none";
  }

  const shown = uniqueNames.slice(0, maxNames).map((name) => `"${name}"`);
  const remaining = uniqueNames.length - shown.length;
  return remaining > 0 ? `${shown.join(", ")} and ${remaining} more` : shown.join(", ");
}

/**
 * Builds the osascript authorization prompt. It always names the network (or
 * action) that triggered the request and lists every network the single
 * approval will prepare, because the setup script covers all of them at once.
 */
function buildNetworkAdminSetupPromptMessage(input: {
  readonly triggerDescription: string;
  readonly networkNames: readonly string[];
  readonly includesBrowserDnsSetup: boolean;
}): string {
  const scope = input.includesBrowserDnsSetup
    ? "loopback aliases, browser DNS aliases, /etc/hosts entries, and the dev TLS certificate"
    : "loopback aliases";

  return (
    `Port Manager needs administrator privileges because ${input.triggerDescription}. ` +
    `This single approval configures ${scope} for all logical networks: ${formatNetworkNameList(input.networkNames)}.`
  );
}

function buildBrowserDnsResolverCleanupScript(
  records: readonly {
    readonly hostname: string;
    readonly secureHostname: string;
    readonly address: string;
  }[],
): string {
  const uniqueRecords = [...new Map(records.map((record) => [record.hostname, record])).values()];
  const lines = ["#!/bin/sh", "set -eu"];

  for (const record of uniqueRecords) {
    const filePath = path.join("/etc/resolver", record.hostname);
    lines.push(
      `if [ -f ${shellQuote(filePath)} ] && grep -q '^# Port Manager browser DNS resolver$' ${shellQuote(filePath)}; then`,
      `  rm -f ${shellQuote(filePath)}`,
      `  ifconfig lo0 -alias ${shellQuote(record.address)} >/dev/null 2>&1 || true`,
      "fi",
    );
  }
  const secureSuffixFilePath = path.join("/etc/resolver", BROWSER_SECURE_DNS_SUFFIX);
  lines.push(
    `if [ -f ${shellQuote(secureSuffixFilePath)} ] && grep -q '^# Port Manager browser DNS resolver$' ${shellQuote(secureSuffixFilePath)}; then`,
    `  rm -f ${shellQuote(secureSuffixFilePath)}`,
    "fi",
  );
  appendLegacyBrowserDnsResolverCleanupLines(lines);

  appendBrowserDnsHostsCleanupLines(lines);
  lines.push("dscacheutil -flushcache >/dev/null 2>&1 || true");
  lines.push("killall -HUP mDNSResponder >/dev/null 2>&1 || true");
  return `${lines.join("\n")}\n`;
}

function appendLegacyBrowserDnsResolverCleanupLines(lines: string[]): void {
  for (const suffix of BROWSER_LEGACY_SECURE_DNS_SUFFIXES) {
    const legacySuffixFilePath = path.join("/etc/resolver", suffix);
    lines.push(
      `if [ -f ${shellQuote(legacySuffixFilePath)} ] && grep -q '^# Port Manager browser DNS resolver$' ${shellQuote(legacySuffixFilePath)}; then`,
      `  rm -f ${shellQuote(legacySuffixFilePath)}`,
      "fi",
    );
  }
}

function buildHostLocalGatewayRedirectSetupScript(redirects: readonly HostLocalGatewayRedirect[]): string {
  const uniqueRedirects = dedupeHostLocalGatewayRedirects(redirects);
  const anchorBody = buildHostLocalGatewayRedirectAnchorBody(uniqueRedirects);
  const lines = [
    "#!/bin/sh",
    "set -eu",
    "mkdir -p /etc/pf.anchors",
  ];

  for (const redirect of uniqueRedirects) {
    lines.push(
      `if ! ifconfig lo0 2>/dev/null | grep -E ${shellQuote(`inet[[:space:]]+${redirect.targetAddress}([[:space:]]|$)`)} >/dev/null 2>&1; then`,
      `  ifconfig lo0 alias ${shellQuote(redirect.targetAddress)} 255.255.255.255`,
      "fi",
    );
  }

  lines.push(
    `cat > ${shellQuote(HOST_LOCAL_GATEWAY_PF_ANCHOR_PATH)} <<'PORTMANAGER_HOST_LOCAL_GATEWAY'`,
    anchorBody.trimEnd(),
    "PORTMANAGER_HOST_LOCAL_GATEWAY",
  );
  appendHostLocalGatewayPfConfigInstallLines(lines);
  lines.push(
    "pfctl -f /etc/pf.conf >/dev/null",
    `pfctl -a ${shellQuote(HOST_LOCAL_GATEWAY_PF_ANCHOR)} -f ${shellQuote(HOST_LOCAL_GATEWAY_PF_ANCHOR_PATH)} >/dev/null`,
    "pfctl -e >/dev/null 2>&1 || true",
  );

  return `${lines.join("\n")}\n`;
}

function buildHostLocalGatewayRedirectAnchorBody(redirects: readonly HostLocalGatewayRedirect[]): string {
  const lines = [HOST_LOCAL_GATEWAY_PF_MARKER];
  for (const redirect of dedupeHostLocalGatewayRedirects(redirects)) {
    lines.push(
      `rdr pass on lo0 inet proto tcp from any to 127.0.0.1 port ${redirect.port} -> ${redirect.targetAddress} port ${redirect.port}`,
    );
  }

  return `${lines.join("\n")}\n`;
}

function isHostLocalGatewayRedirectAnchorCurrent(redirects: readonly HostLocalGatewayRedirect[]): boolean {
  const expected = buildHostLocalGatewayRedirectAnchorBody(redirects).trim();
  try {
    const anchorCurrent = syncFs.readFileSync(HOST_LOCAL_GATEWAY_PF_ANCHOR_PATH, "utf8").trim() === expected;
    return anchorCurrent && (redirects.length === 0 || isHostLocalGatewayRedirectMainConfigCurrent());
  } catch {
    return redirects.length === 0 && !isHostLocalGatewayRedirectMainConfigCurrent();
  }
}

function appendHostLocalGatewayPfConfigInstallLines(lines: string[]): void {
  lines.push(
    `__pm_rdr_anchor=${shellQuote(HOST_LOCAL_GATEWAY_PF_RDR_ANCHOR_LINE)}`,
    `__pm_load_anchor=${shellQuote(HOST_LOCAL_GATEWAY_PF_LOAD_ANCHOR_LINE)}`,
    `__pm_legacy_anchor=${shellQuote(HOST_LOCAL_GATEWAY_PF_LEGACY_ANCHOR_LINE)}`,
    'if ! grep -Fxq "$__pm_rdr_anchor" /etc/pf.conf || ! grep -Fxq "$__pm_load_anchor" /etc/pf.conf || grep -Fxq "$__pm_legacy_anchor" /etc/pf.conf; then',
    '  __pm_pf_conf_tmp="$(mktemp /tmp/portmanager-pf.conf.XXXXXX)"',
    "  awk -v rdr_anchor=\"$__pm_rdr_anchor\" -v load_anchor=\"$__pm_load_anchor\" -v legacy_anchor=\"$__pm_legacy_anchor\" '",
    "    BEGIN { inserted = 0 }",
    "    $0 == rdr_anchor || $0 == load_anchor || $0 == legacy_anchor { next }",
    "    {",
    "      print",
    "      if (!inserted && $0 ~ /^rdr-anchor[[:space:]]/) {",
    "        print rdr_anchor",
    "        inserted = 1",
    "      }",
    "    }",
    "    END {",
    "      if (!inserted) {",
    "        print rdr_anchor",
    "      }",
    "      print load_anchor",
    "    }",
    "  ' /etc/pf.conf > \"$__pm_pf_conf_tmp\"",
    '  cat "$__pm_pf_conf_tmp" > /etc/pf.conf',
    '  rm -f "$__pm_pf_conf_tmp"',
    "fi",
  );
}

function isHostLocalGatewayRedirectMainConfigCurrent(): boolean {
  try {
    const lines = syncFs.readFileSync("/etc/pf.conf", "utf8").split(/\r?\n/);
    return (
      lines.includes(HOST_LOCAL_GATEWAY_PF_RDR_ANCHOR_LINE) &&
      lines.includes(HOST_LOCAL_GATEWAY_PF_LOAD_ANCHOR_LINE) &&
      !lines.includes(HOST_LOCAL_GATEWAY_PF_LEGACY_ANCHOR_LINE)
    );
  } catch {
    return false;
  }
}

function hostLocalGatewayRedirectSignature(redirects: readonly HostLocalGatewayRedirect[]): string {
  return dedupeHostLocalGatewayRedirects(redirects)
    .map((redirect) => `${redirect.port}:${redirect.networkId}:${redirect.targetAddress}`)
    .join("|");
}

function dedupeHostLocalGatewayRedirects(
  redirects: readonly HostLocalGatewayRedirect[],
): readonly HostLocalGatewayRedirect[] {
  const redirectsByPort = new Map<number, HostLocalGatewayRedirect>();
  for (const redirect of redirects) {
    if (!redirectsByPort.has(redirect.port)) {
      redirectsByPort.set(redirect.port, redirect);
    }
  }

  return [...redirectsByPort.values()].sort(
    (left, right) => left.port - right.port || left.networkId.localeCompare(right.networkId),
  );
}

function appendBrowserDnsHostsInstallLines(
  lines: string[],
  records: readonly { readonly hostname: string; readonly address: string }[],
): void {
  appendBrowserDnsHostsCleanupLines(lines);
  lines.push(
    "cat >> /etc/hosts <<'PORTMANAGER_HOSTS'",
    BROWSER_DNS_HOSTS_BLOCK_BEGIN,
    ...records.map((record) => `${record.address}\t${record.hostname}`),
    BROWSER_DNS_HOSTS_BLOCK_END,
    "PORTMANAGER_HOSTS",
  );
}

function appendBrowserTlsCertificateInstallLines(
  lines: string[],
  records: readonly { readonly hostname: string; readonly secureHostname?: string }[],
  options: { readonly forceTlsRenewal?: boolean } = {},
): void {
  const hostnames = buildBrowserTlsHostnames(records);
  if (hostnames.length === 0) {
    return;
  }

  const currentUser = resolveCurrentUserName();
  const sanLines = hostnames.map((hostname, index) => `DNS.${index + 1} = ${hostname}`);
  const serverConfig = [
    ...BROWSER_TLS_SERVER_OPENSSL_CONFIG_HEADER_LINES,
    ...sanLines,
    "IP.1 = 127.0.0.1",
  ];
  const caConfig = BROWSER_TLS_CA_OPENSSL_CONFIG_LINES;

  lines.push(
    "# Port Manager browser TLS certificate",
    `__pm_tls_dir=${shellQuote(BROWSER_TLS_DIRECTORY)}`,
    `__pm_tls_ca_cert=${shellQuote(BROWSER_TLS_CA_CERT_PATH)}`,
    `__pm_tls_ca_key=${shellQuote(BROWSER_TLS_CA_KEY_PATH)}`,
    `__pm_tls_server_cert=${shellQuote(BROWSER_TLS_SERVER_CERT_PATH)}`,
    `__pm_tls_server_key=${shellQuote(BROWSER_TLS_SERVER_KEY_PATH)}`,
    `__pm_tls_hosts_file=${shellQuote(BROWSER_TLS_HOSTNAMES_MARKER_PATH)}`,
    `__pm_tls_owner_user=${shellQuote(currentUser ?? "")}`,
    'mkdir -p "$__pm_tls_dir"',
    "if ! command -v openssl >/dev/null 2>&1; then",
    "  echo 'Port Manager browser TLS setup requires openssl.' >&2",
    "  exit 1",
    "fi",
    ...(options.forceTlsRenewal === true
      ? [
          "# Forced renewal always reissues the leaf certificate; the root CA is",
          "# kept so existing keychain trust keeps working.",
          'rm -f "$__pm_tls_server_cert" "$__pm_tls_server_key" "$__pm_tls_hosts_file"',
        ]
      : []),
    "__pm_tls_ca_rotated=0",
    `if [ ! -f "$__pm_tls_ca_cert" ] || [ ! -f "$__pm_tls_ca_key" ] || ! openssl x509 -checkend ${BROWSER_TLS_RENEW_WINDOW_SECONDS} -noout -in "$__pm_tls_ca_cert" >/dev/null 2>&1; then`,
    '  rm -f "$__pm_tls_ca_cert" "$__pm_tls_ca_key"',
    "  __pm_tls_ca_rotated=1",
    '  __pm_tls_ca_conf="$__pm_tls_dir/root-ca.conf"',
    "  cat > \"$__pm_tls_ca_conf\" <<'PORTMANAGER_TLS_CA_CONF'",
    ...caConfig,
    "PORTMANAGER_TLS_CA_CONF",
    '  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -sha256 -keyout "$__pm_tls_ca_key" -out "$__pm_tls_ca_cert" -config "$__pm_tls_ca_conf" -extensions v3_ca',
    "fi",
    'if [ -n "$__pm_tls_owner_user" ]; then',
    '  __pm_tls_owner_group=$(id -gn "$__pm_tls_owner_user" 2>/dev/null || printf staff)',
    '  chown "$__pm_tls_owner_user:$__pm_tls_owner_group" "$__pm_tls_ca_cert" 2>/dev/null || true',
    "fi",
    'chmod 600 "$__pm_tls_ca_key" 2>/dev/null || true',
    'chmod 644 "$__pm_tls_ca_cert" 2>/dev/null || true',
    'cat > "$__pm_tls_hosts_file.tmp" <<\'PORTMANAGER_TLS_HOSTS\'',
    ...hostnames,
    "PORTMANAGER_TLS_HOSTS",
    "__pm_tls_needs_leaf=1",
    // The leaf is reused only when its hostname set matches, its issuer CA was
    // not rotated, and it stays valid past the renewal window.
    `if [ "$__pm_tls_ca_rotated" = "0" ] && [ -f "$__pm_tls_server_cert" ] && [ -f "$__pm_tls_server_key" ] && [ -f "$__pm_tls_hosts_file" ] && cmp -s "$__pm_tls_hosts_file.tmp" "$__pm_tls_hosts_file" && openssl x509 -checkend ${BROWSER_TLS_RENEW_WINDOW_SECONDS} -noout -in "$__pm_tls_server_cert" >/dev/null 2>&1; then`,
    "  __pm_tls_needs_leaf=0",
    "fi",
    'if [ "$__pm_tls_needs_leaf" = "1" ]; then',
    '  __pm_tls_server_conf="$__pm_tls_dir/server.conf"',
    '  __pm_tls_server_csr="$__pm_tls_dir/server.csr"',
    "  cat > \"$__pm_tls_server_conf\" <<'PORTMANAGER_TLS_SERVER_CONF'",
    ...serverConfig,
    "PORTMANAGER_TLS_SERVER_CONF",
    '  openssl req -new -newkey rsa:2048 -nodes -sha256 -keyout "$__pm_tls_server_key" -out "$__pm_tls_server_csr" -config "$__pm_tls_server_conf"',
    '  openssl x509 -req -in "$__pm_tls_server_csr" -CA "$__pm_tls_ca_cert" -CAkey "$__pm_tls_ca_key" -CAcreateserial -days 825 -sha256 -out "$__pm_tls_server_cert" -extfile "$__pm_tls_server_conf" -extensions v3_req',
    '  mv "$__pm_tls_hosts_file.tmp" "$__pm_tls_hosts_file"',
    '  rm -f "$__pm_tls_server_csr"',
    "else",
    '  rm -f "$__pm_tls_hosts_file.tmp"',
    "fi",
    'if [ -n "$__pm_tls_owner_user" ]; then',
    '  __pm_tls_owner_group=$(id -gn "$__pm_tls_owner_user" 2>/dev/null || printf staff)',
    '  chown "$__pm_tls_owner_user:$__pm_tls_owner_group" "$__pm_tls_server_cert" "$__pm_tls_server_key" "$__pm_tls_hosts_file" 2>/dev/null || true',
    "fi",
    'chmod 600 "$__pm_tls_server_key" 2>/dev/null || true',
    'chmod 644 "$__pm_tls_server_cert" "$__pm_tls_hosts_file" 2>/dev/null || true',
    '__pm_tls_trusted=0',
    '__pm_tls_trust_error="$__pm_tls_dir/trust-error.log"',
    'if security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$__pm_tls_ca_cert" 2>"$__pm_tls_trust_error"; then',
    "  __pm_tls_trusted=1",
    "elif grep -qi 'already exists' \"$__pm_tls_trust_error\"; then",
    "  __pm_tls_trusted=1",
    "fi",
    'if [ "$__pm_tls_trusted" != "1" ] && [ -n "$__pm_tls_owner_user" ]; then',
    '  __pm_tls_owner_home="$(dscl . -read "/Users/$__pm_tls_owner_user" NFSHomeDirectory 2>/dev/null | awk \'{print $2}\' || true)"',
    '  if [ -n "$__pm_tls_owner_home" ]; then',
    '    __pm_tls_owner_keychain="$__pm_tls_owner_home/Library/Keychains/login.keychain-db"',
    '    if [ ! -f "$__pm_tls_owner_keychain" ]; then',
    '      __pm_tls_owner_keychain="$__pm_tls_owner_home/Library/Keychains/login.keychain"',
    "    fi",
    '    if [ -f "$__pm_tls_owner_keychain" ]; then',
    '      # login.keychain uses user trust settings; -d is only for the admin domain.',
    '      if sudo -u "$__pm_tls_owner_user" security add-trusted-cert -r trustRoot -k "$__pm_tls_owner_keychain" "$__pm_tls_ca_cert" 2>"$__pm_tls_trust_error"; then',
    "        __pm_tls_trusted=1",
    "      elif grep -qi 'already exists' \"$__pm_tls_trust_error\"; then",
    "        __pm_tls_trusted=1",
    "      fi",
    "    fi",
    "  fi",
    "fi",
    'if [ "$__pm_tls_trusted" != "1" ]; then',
    "  echo 'Port Manager browser TLS CA trust registration failed. The HTTPS proxy certificate was generated, but browsers may warn until the CA is trusted.' >&2",
    "fi",
    'rm -f "$__pm_tls_trust_error"',
    "unset __pm_tls_dir __pm_tls_ca_cert __pm_tls_ca_key __pm_tls_server_cert __pm_tls_server_key __pm_tls_hosts_file __pm_tls_owner_user __pm_tls_trust_error __pm_tls_trusted __pm_tls_needs_leaf __pm_tls_ca_rotated __pm_tls_owner_home __pm_tls_owner_keychain",
  );
}

/** GUI-launched VS Code may not inherit USER; ask the OS before using environment fallback. */
function resolveCurrentUserName(): string | undefined {
  try {
    const userName = os.userInfo().username.trim();
    if (userName.length > 0) {
      return userName;
    }
  } catch {
    // Minimal container/sandbox environments may not expose passwd metadata.
  }

  const environmentUser = process.env.USER?.trim();
  return environmentUser === undefined || environmentUser.length === 0 ? undefined : environmentUser;
}

/** Finds the login home even when a Dock-launched VS Code lacks HOME. */
function resolveCurrentUserHomeDirectory(): string | undefined {
  try {
    const homeDirectory = os.userInfo().homedir.trim();
    if (homeDirectory.length > 0) {
      return homeDirectory;
    }
  } catch {
    // Fall through to Node/environment lookup in minimal environments.
  }

  try {
    const homeDirectory = os.homedir().trim();
    if (homeDirectory.length > 0) {
      return homeDirectory;
    }
  } catch {
    // HOME remains the last-resort compatibility path.
  }

  const environmentHome = process.env.HOME?.trim();
  return environmentHome === undefined || environmentHome.length === 0 ? undefined : environmentHome;
}

function appendBrowserDnsHostsCleanupLines(lines: string[]): void {
  lines.push(
    "__pm_hosts_tmp=$(mktemp)",
    `sed '/^${escapeSedBasicPattern(BROWSER_DNS_HOSTS_BLOCK_BEGIN)}$/,/^${escapeSedBasicPattern(BROWSER_DNS_HOSTS_BLOCK_END)}$/d' /etc/hosts > "$__pm_hosts_tmp"`,
    'cat "$__pm_hosts_tmp" > /etc/hosts',
    'rm -f "$__pm_hosts_tmp"',
    "unset __pm_hosts_tmp",
  );
}

function isPortManagerLogicalRouterListener(listener: ListeningPort): boolean {
  const processName = listener.processName ?? "";
  const command = listener.command ?? "";
  return processName.includes("portmanager_tcp_router") || command.includes("portmanager_tcp_router");
}

function isTcpPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65_535;
}

function escapeSedBasicPattern(value: string): string {
  return value.replace(/[\\/.*[\]^$]/g, "\\$&");
}

/** Converts the container adapter target into the socket proxy contract. */
function toHostPortProxyTarget(target: ContainerRuntimeTarget): HostPortProxyTarget {
  return {
    host: target.host,
    port: target.port,
  };
}

/** Sends a command into a terminal window using the best available platform route. */
async function sendCommandToTerminalWindow(
  terminalWindow: TerminalWindow,
  command: string,
  processRows: readonly ProcessTableRow[] = [],
  ttyInputHelperPath?: string,
): Promise<boolean> {
  if (await sendCommandToVscodeTerminal(terminalWindow, command, processRows)) {
    return true;
  }

  return sendCommandToExternalTerminalWindow(terminalWindow, command, ttyInputHelperPath);
}

/** Sends a command into an integrated terminal without relying on OS window automation. */
async function sendRoutingScriptToVscodeTerminal(
  terminalWindow: TerminalWindow,
  script: string,
  processRows: readonly ProcessTableRow[] = [],
): Promise<boolean> {
  return sendCommandToVscodeTerminal(terminalWindow, script, processRows);
}

/** Sends a command into an integrated terminal without relying on OS window automation. */
async function sendCommandToVscodeTerminal(
  terminalWindow: TerminalWindow,
  command: string,
  processRows: readonly ProcessTableRow[] = [],
): Promise<boolean> {
  const terminal = await findMatchingVscodeTerminal(terminalWindow, processRows);
  if (terminal === undefined) {
    return false;
  }

  terminal.sendText(command, true);
  return true;
}

/** Brings a terminal window to the foreground without writing input. */
async function revealTerminalWindow(
  terminalWindow: TerminalWindow,
  processRows: readonly ProcessTableRow[] = [],
): Promise<boolean> {
  if (await revealVscodeTerminal(terminalWindow, processRows)) {
    return true;
  }

  return revealExternalTerminalWindow(terminalWindow);
}

/** Finds the matching integrated terminal using process ancestry first and display names as fallback. */
async function findMatchingVscodeTerminal(
  terminalWindow: TerminalWindow,
  processRows: readonly ProcessTableRow[] = [],
): Promise<vscode.Terminal | undefined> {
  const nameMatchedTerminals: vscode.Terminal[] = [];

  for (const terminal of vscode.window.terminals) {
    let processId: number | undefined;

    try {
      processId = await terminal.processId;
    } catch {
      processId = undefined;
    }

    if (isVscodeTerminalNameMatch(terminalWindow, terminal)) {
      nameMatchedTerminals.push(terminal);
    }

    if (processId === undefined || !isVscodeTerminalProcessMatch(terminalWindow, processId, processRows)) {
      continue;
    }

    return terminal;
  }

  if (nameMatchedTerminals.length === 1) {
    return nameMatchedTerminals[0];
  }

  if (
    vscode.window.activeTerminal !== undefined &&
    isVscodeTerminalNameMatch(terminalWindow, vscode.window.activeTerminal)
  ) {
    return vscode.window.activeTerminal;
  }

  return undefined;
}

/** Focuses an integrated terminal when VS Code owns the terminal object. */
async function revealVscodeTerminal(
  terminalWindow: TerminalWindow,
  processRows: readonly ProcessTableRow[] = [],
): Promise<boolean> {
  const terminal = await findMatchingVscodeTerminal(terminalWindow, processRows);
  if (terminal === undefined) {
    return false;
  }

  terminal.show(false);
  return true;
}

/** Matches process-less VS Code pseudoterminals by stable display names only when unambiguous. */
function isVscodeTerminalNameMatch(terminalWindow: TerminalWindow, terminal: vscode.Terminal): boolean {
  const terminalName = normalizeTerminalDisplayName(terminal.name);
  const windowTitle = normalizeTerminalDisplayName(terminalWindow.title);
  const terminalId = normalizeTerminalDisplayName(terminalWindow.terminalId);

  return (
    terminalName.length > 0 &&
    (terminalName === windowTitle ||
      (terminalId.length > 0 && (terminalName === terminalId || terminalName === `Terminal ${terminalId}`)))
  );
}

/** Keeps terminal display-name comparisons insensitive to /dev prefixes and whitespace churn. */
function normalizeTerminalDisplayName(value: string | undefined): string {
  return value?.trim().replace(/^\/dev\//, "") ?? "";
}

/** Matches VS Code's Terminal object process back to a terminal row discovered through ps/TTY. */
function isVscodeTerminalProcessMatch(
  terminalWindow: TerminalWindow,
  terminalProcessId: number,
  processRows: readonly ProcessTableRow[],
): boolean {
  if (
    terminalWindow.rootPid === terminalProcessId ||
    terminalWindow.processGroupId === terminalProcessId ||
    terminalWindow.candidatePids.includes(terminalProcessId)
  ) {
    return true;
  }

  const processContext = buildProcessTreeContext(processRows, terminalProcessId);
  if (processContext === undefined) {
    return false;
  }

  if (processContext.ancestorPids.some((pid) => terminalWindow.candidatePids.includes(pid))) {
    return true;
  }

  const terminalRowsByPid = new Map(processRows.map((row) => [row.pid, row]));
  const relatedRows = [
    processContext.row,
    ...processContext.ancestorPids.flatMap((pid) => {
      const row = terminalRowsByPid.get(pid);
      return row === undefined ? [] : [row];
    }),
  ];

  if (
    terminalWindow.processGroupId !== undefined &&
    relatedRows.some((row) => row.processGroupId === terminalWindow.processGroupId)
  ) {
    return true;
  }

  const terminalId = normalizeProcessTerminalId(terminalWindow.terminalId);
  return (
    terminalId !== undefined &&
    relatedRows.some((row) => normalizeProcessTerminalId(row.terminalId) === terminalId)
  );
}

/** Normalizes ps and AppleScript TTY spellings to the same compact id. */
function normalizeProcessTerminalId(value: string | undefined): string | undefined {
  const normalized = value?.trim().replace(/^\/dev\//, "");
  return normalized === undefined || normalized.length === 0 || normalized === "?" ? undefined : normalized;
}

/** Mirrors the shell marker key sanitizer used when an attached terminal writes its own TSV. */
function sanitizeTerminalAttachmentMarkerKey(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]/g, "_");
  return sanitized.length > 0 ? sanitized : "terminal";
}

/** Finds the visible terminal window that corresponds to a manually executed routing script. */
function findTerminalWindowForMarker(
  marker: TerminalAttachmentMarker,
  terminalWindows: readonly TerminalWindow[],
): TerminalWindow | undefined {
  return terminalWindows.find((terminalWindow) => isTerminalWindowMarkerMatch(marker, terminalWindow));
}

/** Compares marker identity against the same grouped terminal model shown in the sidebar. */
function isTerminalWindowMarkerMatch(marker: TerminalAttachmentMarker, terminalWindow: TerminalWindow): boolean {
  const markerTerminalId = normalizeProcessTerminalId(marker.terminalId);
  const terminalWindowId = normalizeProcessTerminalId(terminalWindow.terminalId);

  if (markerTerminalId !== undefined && terminalWindowId === markerTerminalId) {
    return true;
  }

  if (
    marker.pid !== undefined &&
    (terminalWindow.rootPid === marker.pid || terminalWindow.candidatePids.includes(marker.pid))
  ) {
    return true;
  }

  return marker.processGroupId !== undefined && terminalWindow.processGroupId === marker.processGroupId;
}

/** Keeps manual attachment ids deterministic so refresh can update them idempotently. */
function createManualTerminalAttachmentId(
  networkId: string,
  terminalWindowId: string,
  terminalSessionId: string | undefined,
): string {
  const sessionSuffix = terminalSessionId === undefined ? "" : `:${encodeURIComponent(terminalSessionId)}`;
  return `${MANUAL_TERMINAL_ATTACHMENT_ID_PREFIX}${encodeURIComponent(networkId)}:${encodeURIComponent(
    terminalWindowId,
  )}${sessionSuffix}`;
}

/** Keeps explicit process attachments stable across repeated user actions. */
function createProcessTerminalAttachmentId(networkId: string, pid: number): string {
  return `${PROCESS_TERMINAL_ATTACHMENT_ID_PREFIX}${encodeURIComponent(networkId)}:${pid}`;
}

/** Keeps the current VS Code window PID label stable as the window switches networks. */
function createVscodeWindowProcessAttachmentId(pid: number): string {
  return `${VSCODE_WINDOW_PROCESS_ATTACHMENT_ID_PREFIX}${pid}`;
}

/** Collapses competing marker files so each terminal keeps the latest network label. */
function selectLatestTerminalAttachmentMarkerCandidates(
  candidates: readonly TerminalAttachmentMarkerCandidate[],
): readonly TerminalAttachmentMarkerCandidate[] {
  const selected: TerminalAttachmentMarkerCandidate[] = [];

  for (const candidate of candidates) {
    const existingIndex = selected.findIndex((existing) =>
      terminalAttachmentsShareIdentity(existing.attachment, candidate.attachment),
    );
    if (existingIndex < 0) {
      selected.push(candidate);
      continue;
    }

    if (isAttachmentAtLeastAsNew(candidate.attachment, selected[existingIndex]!.attachment)) {
      selected[existingIndex] = candidate;
    }
  }

  return selected;
}

/** Returns network ids whose marker file was created or rewritten since the previous stat poll. */
function changedTerminalAttachmentMarkerNetworkIds(
  previousRows: readonly TerminalAttachmentMarkerStateRow[],
  nextRows: readonly TerminalAttachmentMarkerStateRow[],
): readonly string[] {
  const previousSignaturesByPath = new Map(previousRows.map((row) => [row.filePath, row.signature]));
  const networkIds = new Set<string>();

  for (const row of nextRows) {
    if (row.networkId === undefined || previousSignaturesByPath.get(row.filePath) === row.signature) {
      continue;
    }

    networkIds.add(row.networkId);
  }

  return [...networkIds];
}

/** Compares attach timestamps while treating malformed legacy values as oldest. */
function isAttachmentAtLeastAsNew(candidate: TerminalAttachment, existing: TerminalAttachment): boolean {
  return parseAttachmentTime(candidate.attachedAt) >= parseAttachmentTime(existing.attachedAt);
}

function parseAttachmentTime(attachedAt: string): number {
  const parsed = Date.parse(attachedAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Parses the TSV marker emitted by copied routing scripts. */
function parseTerminalAttachmentMarker(contents: string, filePath: string): TerminalAttachmentMarker | undefined {
  const line = contents.split(/\r?\n/).find((item) => item.trim().length > 0);

  if (line === undefined) {
    return undefined;
  }

  const [networkIdText, terminalIdText, pidText, processGroupIdText, attachedAtText, terminalSessionIdText] =
    line.split("\t");
  const networkId = networkIdText?.trim();
  const terminalSessionId = normalizeTerminalSessionId(terminalSessionIdText);

  if (networkId === undefined || networkId.length === 0) {
    return undefined;
  }

  const attachedAt =
    attachedAtText !== undefined && Number.isFinite(Date.parse(attachedAtText.trim()))
      ? attachedAtText.trim()
      : new Date().toISOString();

  return {
    networkId,
    ...(terminalSessionId !== undefined ? { terminalSessionId } : {}),
    terminalId: normalizeProcessTerminalId(terminalIdText),
    pid: parseOptionalPositiveInteger(pidText),
    processGroupId: parseOptionalPositiveInteger(processGroupIdText),
    attachedAt,
    filePath,
  };
}

function normalizeTerminalSessionId(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

/** Parses optional shell marker ids without treating blanks as zero. */
function parseOptionalPositiveInteger(value: string | undefined): number | undefined {
  const parsed = value === undefined || value.trim().length === 0 ? Number.NaN : Number.parseInt(value.trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function resolveControlPlaneFocusPid(): number | undefined {
  return parseOptionalPositiveInteger(process.env.VSCODE_PID) ?? (process.ppid > 0 ? process.ppid : undefined);
}

/** Sends a command to every integrated terminal owned by this VS Code window. */
function sendCommandToOpenVscodeTerminals(command: string): number {
  let sentCount = 0;

  for (const terminal of vscode.window.terminals) {
    try {
      terminal.sendText(command, true);
      sentCount += 1;
    } catch {
      // A disposed terminal can remain visible briefly while VS Code settles events.
    }
  }

  return sentCount;
}

/** Sends a routing script into Terminal.app or iTerm2 sessions selected by tty. */
async function sendRoutingScriptToExternalTerminalWindow(
  terminalWindow: TerminalWindow,
  script: string,
  ttyInputHelperPath?: string,
): Promise<boolean> {
  return sendCommandToExternalTerminalWindow(terminalWindow, script, ttyInputHelperPath);
}

/** Sends a command into Terminal.app or iTerm2 sessions selected by tty. */
async function sendCommandToExternalTerminalWindow(
  terminalWindow: TerminalWindow,
  command: string,
  ttyInputHelperPath?: string,
): Promise<boolean> {
  if (process.platform !== "darwin" || terminalWindow.terminalId === undefined) {
    return terminalWindow.terminalId === undefined
      ? false
      : runGenericTtyInput(normalizeTerminalTty(terminalWindow.terminalId), command, ttyInputHelperPath);
  }

  const tty = normalizeTerminalTty(terminalWindow.terminalId);
  return (
    (await runGenericTtyInput(tty, command, ttyInputHelperPath)) ||
    (await runTerminalAppleScript(tty, command)) ||
    (await runITermAppleScript(tty, command))
  );
}

/** Brings an external Terminal.app or iTerm2 session to the foreground by tty. */
async function revealExternalTerminalWindow(terminalWindow: TerminalWindow): Promise<boolean> {
  if (process.platform !== "darwin" || terminalWindow.terminalId === undefined) {
    return false;
  }

  const tty = normalizeTerminalTty(terminalWindow.terminalId);
  return (await revealTerminalAppleScript(tty)) || (await revealITermAppleScript(tty));
}

/** Generic PTY input fallback for terminals that are not exposed through VS Code, Terminal.app, or iTerm2 APIs. */
async function runGenericTtyInput(
  tty: string,
  command: string,
  ttyInputHelperPath: string | undefined,
): Promise<boolean> {
  if (ttyInputHelperPath === undefined || process.platform === "win32") {
    return false;
  }

  try {
    await execFileAsync(ttyInputHelperPath, [tty, command], {
      timeout: 1500,
      maxBuffer: 256 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

/** Terminal.app exposes tty on each tab, which lets us target a window without matching titles. */
async function runTerminalAppleScript(tty: string, script: string): Promise<boolean> {
  const escapedScript = appleScriptString(script);
  const escapedTty = appleScriptString(tty);
  const appleScript = `
if application "Terminal" is not running then return "missing"
tell application "Terminal"
  repeat with windowItem in windows
    repeat with tabItem in tabs of windowItem
      if (tty of tabItem) is "${escapedTty}" then
        do script "${escapedScript}" in tabItem
        return "ok"
      end if
    end repeat
  end repeat
end tell
return "missing"
`;

  return runAppleScript(appleScript);
}

/** Selects the Terminal.app tab owning the target tty and activates its window. */
async function revealTerminalAppleScript(tty: string): Promise<boolean> {
  const escapedTty = appleScriptString(tty);
  const appleScript = `
if application "Terminal" is not running then return "missing"
tell application "Terminal"
  repeat with windowItem in windows
    repeat with tabItem in tabs of windowItem
      if (tty of tabItem) is "${escapedTty}" then
        set selected tab of windowItem to tabItem
        set index of windowItem to 1
        activate
        return "ok"
      end if
    end repeat
  end repeat
end tell
return "missing"
`;

  return runAppleScript(appleScript);
}

/** iTerm2 exposes tty on sessions, so session selection does not depend on mutable titles. */
async function runITermAppleScript(tty: string, script: string): Promise<boolean> {
  const escapedScript = appleScriptString(script);
  const escapedTty = appleScriptString(tty);
  const appleScript = `
if application "iTerm2" is not running then return "missing"
tell application "iTerm2"
  repeat with windowItem in windows
    repeat with tabItem in tabs of windowItem
      repeat with sessionItem in sessions of tabItem
        if (tty of sessionItem) is "${escapedTty}" then
          tell sessionItem to write text "${escapedScript}"
          return "ok"
        end if
      end repeat
    end repeat
  end repeat
end tell
return "missing"
`;

  return runAppleScript(appleScript);
}

/** Selects the iTerm2 session owning the target tty and activates its window. */
async function revealITermAppleScript(tty: string): Promise<boolean> {
  const escapedTty = appleScriptString(tty);
  const appleScript = `
if application "iTerm2" is not running then return "missing"
tell application "iTerm2"
  repeat with windowItem in windows
    repeat with tabItem in tabs of windowItem
      repeat with sessionItem in sessions of tabItem
        if (tty of sessionItem) is "${escapedTty}" then
          select windowItem
          select tabItem
          select sessionItem
          activate
          return "ok"
        end if
      end repeat
    end repeat
  end repeat
end tell
return "missing"
`;

  return runAppleScript(appleScript);
}

/** Focuses the owner process or one of its ancestors without asking the owner extension host to run a command. */
async function focusOwnerWindowByPid(
  ownerPid: number,
  ownerFocusPid: number | undefined,
  processRows: readonly ProcessTableRow[],
): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }

  const pids = collectProcessAndAncestorPids([ownerFocusPid, ownerPid], processRows);
  if (pids.length === 0) {
    return false;
  }

  return focusMacApplicationProcessByPid(pids);
}

/** Reopens the owner project when the OS cannot surface an existing VS Code window by PID. */
async function openControlPlaneOwnerWorkspace(ownerWorkspaceUri: string | undefined): Promise<boolean> {
  if (ownerWorkspaceUri === undefined) {
    return false;
  }

  try {
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.parse(ownerWorkspaceUri), true);
    return true;
  } catch {
    return false;
  }
}

/** Builds a nearest-first PID list so UI process hints are tried before generic ancestors. */
function collectProcessAndAncestorPids(
  candidatePids: readonly (number | undefined)[],
  processRows: readonly ProcessTableRow[],
): readonly number[] {
  const rowsByPid = new Map(processRows.map((row) => [row.pid, row]));
  const pids: number[] = [];
  const seen = new Set<number>();

  for (const candidatePid of candidatePids) {
    if (candidatePid === undefined || !Number.isInteger(candidatePid) || candidatePid <= 0 || seen.has(candidatePid)) {
      continue;
    }

    let cursorPid = candidatePid;
    while (Number.isInteger(cursorPid) && cursorPid > 0 && !seen.has(cursorPid)) {
      pids.push(cursorPid);
      seen.add(cursorPid);

      const row = rowsByPid.get(cursorPid);
      if (row === undefined || row.parentPid <= 0) {
        break;
      }
      cursorPid = row.parentPid;
    }
  }

  return pids;
}

/** macOS exposes foreground control by application-process PID through System Events. */
async function focusMacApplicationProcessByPid(pids: readonly number[]): Promise<boolean> {
  const pidList = pids.join(", ");
  const appleScript = `
tell application "System Events"
  repeat with pidValue in {${pidList}}
    repeat with processItem in application processes
      try
        if (unix id of processItem) is pidValue then
          set frontmost of processItem to true
          return "ok"
        end if
      end try
    end repeat
  end repeat
end tell
return "missing"
`;

  return runAppleScript(appleScript);
}

async function runAppleScript(script: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("osascript", ["-e", script], { timeout: 1500 });
    return stdout.trim() === "ok";
  } catch {
    return false;
  }
}

async function runShellScriptWithAdministratorPrivileges(script: string, prompt: string): Promise<void> {
  const encodedScript = Buffer.from(script, "utf8").toString("base64");
  const command = `printf %s ${shellQuote(encodedScript)} | /usr/bin/base64 -D | /bin/sh`;
  const appleScript = `do shell script "${appleScriptString(command)}" with administrator privileges with prompt "${appleScriptString(prompt)}"`;
  await execFileAsync("osascript", ["-e", appleScript], { timeout: 120_000 });
}

function normalizeTerminalTty(terminalId: string): string {
  return terminalId.startsWith("/dev/") ? terminalId : path.join("/dev", terminalId);
}

/** User-visible terminal title while a shell is attached to a logical network. */
function buildPortManagerTerminalTitle(networkName: string): string {
  return `Port Manager: ${networkName}`;
}

/** Shell fragment that writes an OSC terminal-title escape from inside the PTY. */
function buildTerminalTitleShell(title: string): string {
  return `printf '\\033]0;%s\\007' ${shellQuote(title)} 2>/dev/null || true`;
}

/**
 * Starts a terminal attachment generation and retains its shell-local metadata
 * until the marker writer consumes it. The session id is opaque to consumers
 * and uses only filename-safe components. A non-exported sequence keeps rapid
 * reattachments distinct even in plain sh, where RANDOM is not available.
 */
function buildTerminalSessionIsolationShell(): string {
  return [
    '__pm_tty="${TTY:-}"',
    'if [ -z "$__pm_tty" ]; then __pm_tty="$(command -p tty 2>/dev/null || true)"; fi',
    '__pm_tty="${__pm_tty#/dev/}"',
    'if [ "$__pm_tty" = "not a tty" ] || [ "$__pm_tty" = "?" ]; then __pm_tty=""; fi',
    '__pm_pid="$$"',
    '__pm_pgid="$(command -p ps -o pgid= -p "$$" 2>/dev/null || true)"',
    '__pm_pgid="${__pm_pgid#"${__pm_pgid%%[![:space:]]*}"}"',
    '__pm_pgid="${__pm_pgid%"${__pm_pgid##*[![:space:]]}"}"',
    '__pm_time_values="$(command -p date -u \'+%Y-%m-%dT%H:%M:%SZ|%s\' 2>/dev/null || printf \'%s\' \'1970-01-01T00:00:00Z|0\')"',
    '__pm_attached_at="${__pm_time_values%%|*}"',
    '__pm_session_epoch="${__pm_time_values#*|}"',
    '__pm_session_nonce="${RANDOM:-0}"',
    'case "${__pm_terminal_session_sequence:-}" in ""|*[!0-9]*) __pm_terminal_session_sequence=1 ;; *) __pm_terminal_session_sequence=$((__pm_terminal_session_sequence + 1)) ;; esac',
    'export PORT_MANAGER_TERMINAL_SESSION_ID="pm-${__pm_pid}-${__pm_pgid:-0}-${__pm_session_epoch}-${__pm_terminal_session_sequence}-${__pm_session_nonce}"',
    'export PORT_MANAGER_TERMINAL_SESSION_NETWORK_ID="$PORT_MANAGER_NETWORK_ID"',
    'if [ -n "$__pm_pgid" ]; then export PORT_MANAGER_TERMINAL_PROCESS_GROUP_ID="$__pm_pgid"; else unset PORT_MANAGER_TERMINAL_PROCESS_GROUP_ID; fi',
  ].join("; ");
}

/** Records the metadata already captured by the session initializer. */
function buildTerminalAttachmentMarkerWriteShell(): string {
  return [
    'if [ ! -d "$PORT_MANAGER_TERMINAL_ATTACHMENT_DIR" ]; then mkdir -p "$PORT_MANAGER_TERMINAL_ATTACHMENT_DIR" 2>/dev/null || true; fi',
    '__pm_marker_identity="${PORT_MANAGER_TERMINAL_SESSION_ID:-${__pm_tty:-pid-$__pm_pid}}"',
    '__pm_marker_key="$__pm_marker_identity"',
    'printf \'%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n\' "$PORT_MANAGER_NETWORK_ID" "$__pm_tty" "$__pm_pid" "$__pm_pgid" "$__pm_attached_at" "${PORT_MANAGER_TERMINAL_SESSION_ID:-}" > "$PORT_MANAGER_TERMINAL_ATTACHMENT_DIR/$__pm_marker_key.tsv" 2>/dev/null || true',
    "unset __pm_tty __pm_pid __pm_pgid __pm_time_values __pm_attached_at __pm_session_epoch __pm_session_nonce __pm_marker_identity __pm_marker_key",
  ].join("; ");
}

/**
 * Removes the previous generation marker. Modern markers use the existing
 * session id directly and therefore avoid terminal discovery; the builtin-only
 * sanitizer remains for legacy tty-keyed markers.
 */
function buildTerminalAttachmentMarkerRemoveShell(): string {
  return [
    'if [ -n "${PORT_MANAGER_TERMINAL_ATTACHMENT_DIR:-}" ]; then',
    '__pm_marker_identity="${PORT_MANAGER_TERMINAL_SESSION_ID:-}"',
    'if [ -z "$__pm_marker_identity" ]; then',
    '  __pm_tty="${TTY:-}"',
    '  if [ -z "$__pm_tty" ]; then __pm_tty="$(command -p tty 2>/dev/null || true)"; fi',
    '  __pm_tty="${__pm_tty#/dev/}"',
    '  if [ "$__pm_tty" = "not a tty" ] || [ "$__pm_tty" = "?" ]; then __pm_tty=""; fi',
    '  __pm_marker_identity="${__pm_tty:-pid-$$}"',
    "fi",
    'case "$__pm_marker_identity" in',
    '  *[!A-Za-z0-9._-]*)',
    '    __pm_marker_key=""',
    '    while [ -n "$__pm_marker_identity" ]; do',
    '      __pm_marker_character="${__pm_marker_identity%"${__pm_marker_identity#?}"}"',
    '      __pm_marker_identity="${__pm_marker_identity#?}"',
    '      case "$__pm_marker_character" in',
    '        [A-Za-z0-9._-]) __pm_marker_key="${__pm_marker_key}${__pm_marker_character}" ;;',
    '        *) __pm_marker_key="${__pm_marker_key}_" ;;',
    '      esac',
    "    done",
    "    ;;",
    '  *) __pm_marker_key="$__pm_marker_identity" ;;',
    "esac",
    'if [ -z "$__pm_marker_key" ]; then __pm_marker_key="terminal"; fi',
    'rm -f "$PORT_MANAGER_TERMINAL_ATTACHMENT_DIR/$__pm_marker_key.tsv" 2>/dev/null || true',
    "unset __pm_tty __pm_marker_identity __pm_marker_character __pm_marker_key",
    "fi",
  ].join("\n");
}

function shellExport(name: string, value: string): string {
  return `export ${name}=${shellQuote(value)}`;
}

function shellPrependLibrary(name: string, libraryPath: string): string {
  return shellPrependPathListEntry(name, libraryPath);
}

function shellPrependPathListEntry(name: string, entry: string): string {
  const staleHookSkip = isPortManagerHookLibraryPath(entry)
    ? [
        '  case "$__pm_path_entry" in',
        "    */media/native/libportmanager_hook.dylib|*/media/native/libportmanager_hook.so) continue ;;",
        "  esac",
      ]
    : [];
  return [
    '__pm_path_rest=""',
    `__pm_path_remaining="\${${name}:-}"`,
    'while [ -n "$__pm_path_remaining" ]; do',
    '  case "$__pm_path_remaining" in',
    '    *:*) __pm_path_entry="${__pm_path_remaining%%:*}"; __pm_path_remaining="${__pm_path_remaining#*:}" ;;',
    '    *) __pm_path_entry="$__pm_path_remaining"; __pm_path_remaining="" ;;',
    '  esac',
    `  if [ -z "$__pm_path_entry" ] || [ "$__pm_path_entry" = ${shellQuote(entry)} ]; then`,
    "    continue",
    "  fi",
    ...staleHookSkip,
    '  if [ -z "$__pm_path_rest" ]; then',
    '    __pm_path_rest="$__pm_path_entry"',
    "  else",
    '    __pm_path_rest="$__pm_path_rest:$__pm_path_entry"',
    "  fi",
    "done",
    `export ${name}=${shellQuote(entry)}\${__pm_path_rest:+:$__pm_path_rest}`,
    "unset __pm_path_entry __pm_path_remaining __pm_path_rest",
  ].join("\n");
}

function isPortManagerHookLibraryPath(entry: string): boolean {
  return /(?:^|[/\\])media[/\\]native[/\\]libportmanager_hook\.(?:dylib|so)$/.test(entry);
}

function shellRemovePathListEntry(name: string, entry: string): string {
  const staleHookSkip = isPortManagerHookLibraryPath(entry)
    ? [
        '  case "$__pm_path_entry" in',
        "    */media/native/libportmanager_hook.dylib|*/media/native/libportmanager_hook.so) continue ;;",
        "  esac",
      ]
    : [];
  return [
    '__pm_path_rest=""',
    `__pm_path_remaining="\${${name}:-}"`,
    'while [ -n "$__pm_path_remaining" ]; do',
    '  case "$__pm_path_remaining" in',
    '    *:*) __pm_path_entry="${__pm_path_remaining%%:*}"; __pm_path_remaining="${__pm_path_remaining#*:}" ;;',
    '    *) __pm_path_entry="$__pm_path_remaining"; __pm_path_remaining="" ;;',
    '  esac',
    `  if [ -z "$__pm_path_entry" ] || [ "$__pm_path_entry" = ${shellQuote(entry)} ]; then`,
    "    continue",
    "  fi",
    ...staleHookSkip,
    '  if [ -z "$__pm_path_rest" ]; then',
    '    __pm_path_rest="$__pm_path_entry"',
    "  else",
    '    __pm_path_rest="$__pm_path_rest:$__pm_path_entry"',
    "  fi",
    "done",
    `if [ -n "$__pm_path_rest" ]; then export ${name}="$__pm_path_rest"; else unset ${name}; fi`,
    "unset __pm_path_entry __pm_path_remaining __pm_path_rest",
  ].join("\n");
}

/**
 * Keeps network identity variables internally consistent as soon as the attach
 * script switches networks. Alias readiness is still verified by
 * buildLoopbackAddressRoutingShell; this early export prevents a partially
 * sourced script from leaving the new network id paired with a stale loopback
 * host inherited from the previous terminal attachment.
 */
function buildLoopbackIdentityExportShell(host: string, mode: "auto" | "loopback" | "high-port"): string {
  return [
    shellExport(ACTUAL_LOOPBACK_HOST_ENV, host),
    mode === "high-port" ? `unset ${NETWORK_LOOPBACK_HOST_ENV}` : shellExport(NETWORK_LOOPBACK_HOST_ENV, host),
  ].join("\n");
}

/**
 * Enables loopback-address routing only after the OS can bind the generated
 * address. High-port and same-port modes both depend on this host; auto mode
 * keeps startup non-interactive, while explicit modes may prompt for sudo.
 */
function buildLoopbackAddressRoutingShell(host: string, mode: "auto" | "loopback" | "high-port"): string {
  const quotedHost = shellQuote(host);
  const successCommands = [
    mode === "high-port"
      ? `unset ${NETWORK_LOOPBACK_HOST_ENV}`
      : `export ${NETWORK_LOOPBACK_HOST_ENV}="$__pm_loopback_host"`,
    `export ${ACTUAL_LOOPBACK_HOST_ENV}="$__pm_loopback_host"`,
  ];

  /*
   * High-port routing still needs a dedicated bind host. It keeps the logical
   * localhost listener separate from the actual 5xxxx pool so host apps remain
   * free to use localhost high ports directly.
   */
  if (process.platform !== "darwin") {
    return [`__pm_loopback_host=${quotedHost}`, ...successCommands, `unset __pm_loopback_host`].join("\n");
  }

  const aliasCommand =
    mode === "auto"
      ? `ifconfig lo0 alias "$__pm_loopback_host" 255.255.255.255 >/dev/null 2>&1 || sudo -n ifconfig lo0 alias "$__pm_loopback_host" 255.255.255.255 >/dev/null 2>&1`
      : `ifconfig lo0 alias "$__pm_loopback_host" 255.255.255.255 >/dev/null 2>&1 || sudo ifconfig lo0 alias "$__pm_loopback_host" 255.255.255.255 >/dev/null`;
  const failureMessage =
    mode === "auto"
      ? "Port Manager loopback IP routing unavailable; attach aborted. Set portManager.loopbackAddressRoutingMode to high-port or loopback to allow sudo alias setup."
      : mode === "loopback"
      ? "Port Manager loopback IP routing unavailable; attach aborted."
      : "Port Manager high-port loopback IP routing unavailable; attach aborted.";
  const failureCommands = [
    `unset ${NETWORK_LOOPBACK_HOST_ENV}`,
    `unset ${ACTUAL_LOOPBACK_HOST_ENV}`,
    `export PORT_MANAGER_HOOK=0`,
    `export PORT_MANAGER_HOOK_DISABLED=1`,
    `export PORT_MANAGER_HOOK_DAEMON_STARTED=0`,
    `printf '%s\\n' ${shellQuote(failureMessage)} >&2`,
    `unset __pm_loopback_host`,
    `return 1 2>/dev/null || exit 1`,
  ];

  return [
    `__pm_loopback_host=${quotedHost}`,
    `if ifconfig lo0 2>/dev/null | grep -E "inet[[:space:]]+$__pm_loopback_host([[:space:]]|$)" >/dev/null 2>&1; then`,
    ...successCommands,
    `elif ${aliasCommand}; then`,
    ...successCommands,
    `else`,
    ...failureCommands,
    `fi`,
    `unset __pm_loopback_host`,
  ].join("\n");
}

/**
 * Carries a user-provided BASH_ENV through attach without nesting an older Port
 * Manager network restore script. Network restore scripts are generated state;
 * chaining the previous one replays stale network identity before every
 * non-interactive bash child during network switches.
 */
function buildShellEnvRestoreSelectionShell(globalStoragePath: string, shellEnvRestorePath: string): string {
  const generatedGlobalRestorePath = path.join(globalStoragePath, "portmanager-bash-env.sh");
  const generatedNetworkRestorePattern = `${shellQuote(path.join(globalStoragePath, "portmanager-bash-env-"))}*.sh`;
  const nextRestorePath = shellQuote(shellEnvRestorePath);

  return [
    `__pm_next_bash_env=${nextRestorePath}`,
    '__pm_previous_bash_env="${BASH_ENV:-}"',
    'case "$__pm_previous_bash_env" in',
    `  ${shellQuote(generatedGlobalRestorePath)}|${generatedNetworkRestorePattern})`,
    '    __pm_previous_bash_env="${PORT_MANAGER_PREV_BASH_ENV:-}"',
    "    ;;",
    "esac",
    'case "$__pm_previous_bash_env" in',
    `  ${shellQuote(generatedGlobalRestorePath)}|${generatedNetworkRestorePattern})`,
    '    __pm_previous_bash_env=""',
    "    ;;",
    "esac",
    'if [ -n "$__pm_previous_bash_env" ] && [ "$__pm_previous_bash_env" != "$__pm_next_bash_env" ]; then',
    '  export PORT_MANAGER_PREV_BASH_ENV="$__pm_previous_bash_env"',
    "else",
    "  unset PORT_MANAGER_PREV_BASH_ENV",
    "fi",
    'export BASH_ENV="$__pm_next_bash_env"',
    "unset __pm_next_bash_env __pm_previous_bash_env",
  ].join("\n");
}

/**
 * Native socket routing fails closed when the singleton daemon is unavailable.
 * Terminal attach is often followed immediately by process startup, so the
 * injected shell must both start the daemon when needed and wait until the
 * socket accepts connections before returning control to the prompt.
 */
function buildAgentDaemonEnsureShell(nodeExecutablePath: string): string {
  const daemonUnsetVariables = [
    "DYLD_INSERT_LIBRARIES",
    "LD_PRELOAD",
    "BASH_ENV",
    "ENV",
    "PORT_MANAGER_DYLD_INSERT_LIBRARIES",
    "PORT_MANAGER_LD_PRELOAD",
    "PORT_MANAGER_NETWORK_ID",
    "PORT_MANAGER_NETWORK_NAME",
    NETWORK_DNS_ALIAS_ENV,
    "PORT_MANAGER_ROUTE_TABLE_NETWORK_ID",
    "PORT_MANAGER_BORROWED_NETWORK_ID",
    "PORT_MANAGER_ROUTES_FILE",
    "PORT_MANAGER_COMPOSE_ROUTING_FILE",
    "PORT_MANAGER_COMPOSE_LOGICAL_PORTS",
    "PORT_MANAGER_COMPOSE_REFRESH_WAIT_MS",
    "PORT_MANAGER_TERMINAL_ATTACHMENT_DIR",
    "PORT_MANAGER_TERMINAL_SESSION_ID",
    "PORT_MANAGER_TERMINAL_SESSION_NETWORK_ID",
    "PORT_MANAGER_TERMINAL_PROCESS_GROUP_ID",
    "PORT_MANAGER_PRELOAD_REPAIR",
    "PORT_MANAGER_RUNTIME_SHIM_READY",
    "PORT_MANAGER_RUNTIME_SHIM_DIR",
    "PORT_MANAGER_HOOK_DAEMON_STARTED",
    "PORT_MANAGER_EXPECTED_VERSION",
    ACTUAL_LOOPBACK_HOST_ENV,
    NETWORK_LOOPBACK_HOST_ENV,
    "NEWDLOPS_PM_NETWORK_ID",
    "NEWDLOPS_PM_BORROWED_NETWORK_ID",
  ].join(" ");
  const daemonRuntimeExports = `export PORT_MANAGER_HOOK_DISABLED=1 PORT_MANAGER_HOOK=0 ${ELECTRON_RUN_AS_NODE}=1`;
  const daemonRuntimeCommand = (command: string): string =>
    `( unset ${daemonUnsetVariables}; ${daemonRuntimeExports}; ${command} )`;
  const daemonLaunchCommand = (command: string): string =>
    daemonRuntimeCommand(
      `if command -v setsid >/dev/null 2>&1; then setsid ${command} </dev/null >/tmp/newdlops-portmanager-agent.log 2>&1 & else nohup ${command} </dev/null >/tmp/newdlops-portmanager-agent.log 2>&1 & fi`,
    );
  const nodeProbeScript = [
    'const net=require("node:net");',
    'const fs=require("node:fs");',
    'const path=require("node:path");',
    'const socketPath=process.argv[1];',
    'const expected=process.argv[2];',
    'function removeSocket(){try{if(process.platform!=="win32")fs.unlinkSync(socketPath);}catch{}}',
    'function normalize(value){if(!value)return "";try{return fs.realpathSync.native(value);}catch{return path.resolve(value);}}',
    'function isOlder(startedAt,file){const started=Date.parse(startedAt||"");if(!Number.isFinite(started))return false;try{return started+1000<fs.statSync(file).mtimeMs;}catch{return false;}}',
    'let timer;',
    'let done=false;',
    'const socket=net.createConnection(socketPath);',
    'function finish(code,remove){if(done)return;done=true;if(timer)clearTimeout(timer);try{socket.destroy();}catch{}if(remove)removeSocket();process.exit(code);}',
    'let buffer="";',
    'timer=setTimeout(()=>finish(1,false),350);',
    'socket.setEncoding("utf8");',
    'socket.once("connect",()=>{socket.write(JSON.stringify({id:"probe",method:"daemonStatus"})+"\\n");});',
    'socket.once("error",()=>finish(1,false));',
    'socket.on("data",(chunk)=>{buffer+=chunk;const lineEnd=buffer.indexOf("\\n");if(lineEnd<0)return;try{const message=JSON.parse(buffer.slice(0,lineEnd));const daemon=message&&message.payload;const actual=normalize(daemon&&daemon.agentMainPath);const expectedPath=normalize(expected);if(!actual||actual!==expectedPath||isOlder(daemon&&daemon.startedAt,expected)){finish(1,false);return;}finish(0,false);}catch{finish(1,true);}});',
  ].join("");
  const staleLockScript = [
    'const fs=require("node:fs");',
    'const lock=process.argv[1];',
    'try{const age=Date.now()-fs.statSync(lock).mtimeMs;process.exit(age>15000?0:1);}catch{process.exit(1);}',
  ].join("");
  const nodeProbeCommand = daemonRuntimeCommand(`${shellQuote(nodeExecutablePath)} -e ${shellQuote(
    nodeProbeScript,
  )} "$PORT_MANAGER_AGENT_SOCKET" "$PORT_MANAGER_AGENT_MAIN"`);
  const nativeProbeCommand = daemonRuntimeCommand(
    '"$PORT_MANAGER_AGENT_EXECUTABLE" --probe --socket "$PORT_MANAGER_AGENT_SOCKET" --agent-main "$PORT_MANAGER_AGENT_MAIN"',
  );
  const probeCommand = `if [ -x "$PORT_MANAGER_AGENT_EXECUTABLE" ]; then ${nativeProbeCommand} || ${nodeProbeCommand}; else ${nodeProbeCommand}; fi`;
  const nodeStaleLockCommand = daemonRuntimeCommand(`${shellQuote(nodeExecutablePath)} -e ${shellQuote(
    staleLockScript,
  )} "$__pm_agent_lock"`);
  const nativeStaleLockCommand = daemonRuntimeCommand(
    '"$PORT_MANAGER_AGENT_EXECUTABLE" --lock-stale "$__pm_agent_lock"',
  );
  const staleLockCommand = `if [ -x "$PORT_MANAGER_AGENT_EXECUTABLE" ]; then ${nativeStaleLockCommand} || ${nodeStaleLockCommand}; else ${nodeStaleLockCommand}; fi`;
  const nativeAgentLaunchCommand = daemonLaunchCommand(
    `"$PORT_MANAGER_AGENT_EXECUTABLE" --socket "$PORT_MANAGER_AGENT_SOCKET" --route-table "$PORT_MANAGER_GLOBAL_ROUTES_FILE" --agent-main "$PORT_MANAGER_AGENT_MAIN"`,
  );
  const nodeAgentLaunchCommand = daemonLaunchCommand(
    `${shellQuote(
      nodeExecutablePath,
    )} "$PORT_MANAGER_AGENT_MAIN" --socket "$PORT_MANAGER_AGENT_SOCKET" --route-table "$PORT_MANAGER_GLOBAL_ROUTES_FILE"`,
  );

  return [
    `__pm_agent_ready=0`,
    `__pm_agent_lock="\${PORT_MANAGER_AGENT_SOCKET}.startup.lock"`,
    `__pm_agent_lock_acquired=0`,
    `if [ -S "$PORT_MANAGER_AGENT_SOCKET" ]; then`,
    `${probeCommand} >/dev/null 2>&1 && __pm_agent_ready=1`,
    `fi`,
    `if [ "$__pm_agent_ready" != "1" ]; then`,
    `if mkdir "$__pm_agent_lock" 2>/dev/null; then`,
    `__pm_agent_lock_acquired=1`,
    `elif [ -d "$__pm_agent_lock" ] && ${staleLockCommand} >/dev/null 2>&1; then`,
    `rmdir "$__pm_agent_lock" 2>/dev/null || true`,
    `mkdir "$__pm_agent_lock" 2>/dev/null && __pm_agent_lock_acquired=1`,
    `fi`,
    `if [ "$__pm_agent_lock_acquired" = "1" ]; then`,
    `if [ -S "$PORT_MANAGER_AGENT_SOCKET" ]; then`,
    `__pm_agent_wait_count=0`,
    `while [ $__pm_agent_wait_count -lt 2 ]; do`,
    `${probeCommand} >/dev/null 2>&1 && __pm_agent_ready=1 && break`,
    `__pm_agent_wait_count=$((__pm_agent_wait_count + 1))`,
    `sleep 0.1`,
    `done`,
    `fi`,
    `if [ "$__pm_agent_ready" != "1" ]; then`,
    `rm -f "$PORT_MANAGER_AGENT_SOCKET" 2>/dev/null || true`,
    `if [ -x "$PORT_MANAGER_AGENT_EXECUTABLE" ]; then`,
    `${nativeAgentLaunchCommand}`,
    `else`,
    `${nodeAgentLaunchCommand}`,
    `fi`,
    `__pm_agent_wait_count=0`,
    `while [ $__pm_agent_wait_count -lt 20 ]; do`,
    `${probeCommand} >/dev/null 2>&1 && __pm_agent_ready=1 && break`,
    `__pm_agent_wait_count=$((__pm_agent_wait_count + 1))`,
    `sleep 0.1`,
    `done`,
    `fi`,
    `rmdir "$__pm_agent_lock" 2>/dev/null || true`,
    `else`,
    `__pm_agent_wait_count=0`,
    `while [ $__pm_agent_wait_count -lt 20 ]; do`,
    `${probeCommand} >/dev/null 2>&1 && __pm_agent_ready=1 && break`,
    `__pm_agent_wait_count=$((__pm_agent_wait_count + 1))`,
    `sleep 0.1`,
    `done`,
    `fi`,
    `unset __pm_agent_wait_count`,
    `fi`,
    `if [ "$__pm_agent_ready" = "1" ]; then`,
    `export PORT_MANAGER_HOOK_DAEMON_STARTED=1`,
    `else`,
    `export PORT_MANAGER_HOOK=0`,
    `export PORT_MANAGER_HOOK_DISABLED=1`,
    `export PORT_MANAGER_HOOK_DAEMON_STARTED=0`,
    `printf '%s\\n' 'Port Manager routing unavailable: local daemon did not become ready.' >&2`,
    `fi`,
    `unset __pm_agent_ready __pm_agent_lock __pm_agent_lock_acquired`,
  ].join("\n");
}

/**
 * Marks terminal routing ready only after PATH-visible runtime shims exist.
 * The native preload can be active while shell command lookup still points at
 * old shims, so attach waits for this cheap filesystem check before publishing
 * the terminal marker or printing the active prompt.
 */
function buildRuntimeShimReadinessShell(runtimeShimDirectory: string | undefined): string {
  if (runtimeShimDirectory === undefined) {
    return "export PORT_MANAGER_RUNTIME_SHIM_READY=1";
  }

  return [
    "export PORT_MANAGER_RUNTIME_SHIM_READY=0",
    "__pm_runtime_shim_missing=0",
    'if [ -z "${PORT_MANAGER_RUNTIME_SHIM_DIR:-}" ] || [ ! -d "$PORT_MANAGER_RUNTIME_SHIM_DIR" ]; then',
    "  __pm_runtime_shim_missing=1",
    "else",
    `  for __pm_shim_name in ${TERMINAL_RUNTIME_SHIM_READY_CHECK_NAMES.join(" ")}; do`,
    '    if [ ! -x "$PORT_MANAGER_RUNTIME_SHIM_DIR/$__pm_shim_name" ]; then',
    "      __pm_runtime_shim_missing=1",
    "      break",
    "    fi",
    "  done",
    '  case ":$PATH:" in',
    '    *":$PORT_MANAGER_RUNTIME_SHIM_DIR:"*) ;;',
    "    *) __pm_runtime_shim_missing=1 ;;",
    "  esac",
    "fi",
    'if [ "$__pm_runtime_shim_missing" = "0" ]; then',
    "  export PORT_MANAGER_RUNTIME_SHIM_READY=1",
    "else",
    "  export PORT_MANAGER_HOOK=0",
    "  export PORT_MANAGER_HOOK_DISABLED=1",
    "  export PORT_MANAGER_RUNTIME_SHIM_READY=0",
    "  printf '%s\\n' 'Port Manager routing unavailable: runtime shim check failed.' >&2",
    "fi",
    "unset __pm_runtime_shim_missing __pm_shim_name",
  ].join("\n");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildBackgroundContainerRefreshControlPath(kind: "stamp" | "lock"): string {
  const routeTablePath = getDefaultRouteTablePath();
  const parsedPath = path.parse(routeTablePath);
  return path.join(parsedPath.dir, `${parsedPath.name.replace("routes", "container-refresh")}.${kind}`);
}

function buildLogicalRouterOwnerControlPath(kind: "owner" | "lock"): string {
  const routeTablePath = getDefaultRouteTablePath();
  const parsedPath = path.parse(routeTablePath);
  return path.join(parsedPath.dir, `${parsedPath.name.replace("routes", "logical-router-owner")}.${kind}`);
}

function buildBrowserNetworkProxyOwnerControlPath(kind: "owner" | "lock"): string {
  const routeTablePath = getDefaultRouteTablePath();
  const parsedPath = path.parse(routeTablePath);
  return path.join(parsedPath.dir, `${parsedPath.name.replace("routes", "browser-network-proxy-owner")}.${kind}`);
}

function buildControlPlaneOwnerControlPath(kind: "owner" | "lock"): string {
  const routeTablePath = getDefaultRouteTablePath();
  const parsedPath = path.parse(routeTablePath);
  return path.join(parsedPath.dir, `${parsedPath.name.replace("routes", "control-plane-owner")}.${kind}`);
}

/**
 * Elects one VS Code extension host to run automatic control-plane side effects.
 * This keeps Docker/Podman discovery, terminal marker polling, generated-file
 * repair, and terminal env collection refresh from multiplying by window count.
 */
/**
 * True when this process' own lease document is fresh enough to skip a rewrite.
 * Owner lease contents are constant per process apart from updatedAt, so
 * rewriting more often than the renew interval only churns disks and wakes
 * every other window's lease-file watcher.
 */
function isOwnOwnerLeaseRenewalCurrent(owner: LogicalRouterOwnerDocument, nowMs: number): boolean {
  const updatedAtMs = Date.parse(owner.updatedAt);
  return !Number.isNaN(updatedAtMs) && nowMs - updatedAtMs < OWNER_LEASE_RENEW_INTERVAL_MS && nowMs >= updatedAtMs;
}

function tryAcquireControlPlaneOwnerLease(): boolean {
  const nowMs = Date.now();
  const owner = readControlPlaneOwner();
  if (owner?.pid === process.pid) {
    return isOwnOwnerLeaseRenewalCurrent(owner, nowMs) || writeControlPlaneOwnerLease(nowMs);
  }

  if (isActiveControlPlaneOwner(owner, nowMs)) {
    return false;
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let lockFd: number | undefined;

    try {
      ensureControlPlaneOwnerControlDirectory();
      lockFd = syncFs.openSync(CONTROL_PLANE_OWNER_LOCK_PATH, "wx");
      syncFs.writeFileSync(lockFd, `${process.pid}\n${new Date(nowMs).toISOString()}\n`, "utf8");
    } catch (error) {
      if (lockFd !== undefined) {
        closeFileDescriptor(lockFd);
      }

      if (isNodeErrorWithCode(error, "EEXIST")) {
        removeStaleControlPlaneOwnerLock();
        continue;
      }

      return false;
    }

    try {
      const currentOwner = readControlPlaneOwner();
      if (currentOwner?.pid !== process.pid && isActiveControlPlaneOwner(currentOwner, nowMs)) {
        return false;
      }

      return writeControlPlaneOwnerLease(nowMs);
    } finally {
      closeFileDescriptor(lockFd);
      try {
        syncFs.rmSync(CONTROL_PLANE_OWNER_LOCK_PATH, { force: true });
      } catch {
        // A stale lock will be removed by a later owner election attempt.
      }
    }
  }

  return false;
}

function releaseControlPlaneOwnerLease(): void {
  const owner = readControlPlaneOwner();
  if (owner?.pid !== process.pid) {
    return;
  }

  try {
    syncFs.rmSync(CONTROL_PLANE_OWNER_PATH, { force: true });
  } catch {
    // Stale owner leases expire naturally when another window refreshes routing.
  } finally {
    invalidateControlPlaneOwnerDisplayCache();
  }
}

function readControlPlaneOwner(): LogicalRouterOwnerDocument | undefined {
  return readOwnerDocument(CONTROL_PLANE_OWNER_PATH);
}

interface ControlPlaneOwnerDisplayCache {
  readonly readAtMs: number;
  readonly owner: LogicalRouterOwnerDocument | undefined;
}

let controlPlaneOwnerDisplayCache: ControlPlaneOwnerDisplayCache | undefined;

function invalidateControlPlaneOwnerDisplayCache(): void {
  controlPlaneOwnerDisplayCache = undefined;
}

/**
 * Display-only owner read used by snapshot construction. Tree renders call
 * getSnapshot several times per repaint; the lease-file watcher invalidates
 * this cache, so election paths keep their direct uncached reads.
 */
function readControlPlaneOwnerForDisplay(nowMs: number): LogicalRouterOwnerDocument | undefined {
  const cache = controlPlaneOwnerDisplayCache;
  if (cache !== undefined && nowMs - cache.readAtMs < CONTROL_PLANE_STATUS_CACHE_TTL_MS) {
    return cache.owner;
  }

  const owner = readControlPlaneOwner();
  controlPlaneOwnerDisplayCache = { readAtMs: nowMs, owner };
  return owner;
}

function writeControlPlaneOwnerLease(nowMs: number): boolean {
  try {
    ensureControlPlaneOwnerControlDirectory();
    syncFs.writeFileSync(
      CONTROL_PLANE_OWNER_PATH,
      `${JSON.stringify({
        pid: process.pid,
        focusPid: resolveControlPlaneFocusPid(),
        title: buildCurrentVsCodeWindowTitle(),
        workspaceUri: buildCurrentVsCodeProjectUri(),
        updatedAt: new Date(nowMs).toISOString(),
      })}\n`,
      "utf8",
    );
    invalidateControlPlaneOwnerDisplayCache();
    return true;
  } catch {
    return false;
  }
}

function isActiveControlPlaneOwner(owner: LogicalRouterOwnerDocument | undefined, nowMs: number): boolean {
  if (owner === undefined) {
    return false;
  }

  if (nowMs - Date.parse(owner.updatedAt) >= CONTROL_PLANE_OWNER_LEASE_MS) {
    return false;
  }

  return isProcessAlive(owner.pid);
}

function removeStaleControlPlaneOwnerLock(): void {
  try {
    const stats = syncFs.statSync(CONTROL_PLANE_OWNER_LOCK_PATH);
    if (Date.now() - stats.mtimeMs >= CONTROL_PLANE_OWNER_LOCK_STALE_MS) {
      syncFs.rmSync(CONTROL_PLANE_OWNER_LOCK_PATH, { force: true });
    }
  } catch {
    // Missing lock files are expected between owner election attempts.
  }
}

function ensureControlPlaneOwnerControlDirectory(): void {
  syncFs.mkdirSync(path.dirname(CONTROL_PLANE_OWNER_PATH), { recursive: true });
}

/**
 * Elects one VS Code extension host to own localhost logical router processes.
 * Logical routers bind fixed localhost ports, so letting every window reconcile
 * them independently can split ports across windows and cause repeated handoff.
 */
function tryAcquireLogicalRouterOwnerLease(): boolean {
  const nowMs = Date.now();
  const owner = readLogicalRouterOwner();
  if (owner?.pid === process.pid) {
    return isOwnOwnerLeaseRenewalCurrent(owner, nowMs) || writeLogicalRouterOwnerLease(nowMs);
  }

  if (isActiveLogicalRouterOwner(owner, nowMs)) {
    return false;
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let lockFd: number | undefined;

    try {
      ensureLogicalRouterOwnerControlDirectory();
      lockFd = syncFs.openSync(LOGICAL_ROUTER_OWNER_LOCK_PATH, "wx");
      syncFs.writeFileSync(lockFd, `${process.pid}\n${new Date(nowMs).toISOString()}\n`, "utf8");
    } catch (error) {
      if (lockFd !== undefined) {
        closeFileDescriptor(lockFd);
      }

      if (isNodeErrorWithCode(error, "EEXIST")) {
        removeStaleLogicalRouterOwnerLock();
        continue;
      }

      return false;
    }

    try {
      const currentOwner = readLogicalRouterOwner();
      if (currentOwner?.pid !== process.pid && isActiveLogicalRouterOwner(currentOwner, nowMs)) {
        return false;
      }

      return writeLogicalRouterOwnerLease(nowMs);
    } finally {
      closeFileDescriptor(lockFd);
      try {
        syncFs.rmSync(LOGICAL_ROUTER_OWNER_LOCK_PATH, { force: true });
      } catch {
        // A stale lock will be removed by a later owner election attempt.
      }
    }
  }

  return false;
}

function releaseLogicalRouterOwnerLease(): void {
  const owner = readLogicalRouterOwner();
  if (owner?.pid !== process.pid) {
    return;
  }

  try {
    syncFs.rmSync(LOGICAL_ROUTER_OWNER_PATH, { force: true });
  } catch {
    // Stale owner leases expire naturally when another window refreshes routing.
  }
}

/**
 * Elects one VS Code extension host to own browser DNS proxy listeners.
 * DNS records point to fixed per-network loopback addresses, so only one host
 * should decide which public ports are active for those addresses.
 */
function tryAcquireBrowserNetworkProxyOwnerLease(): boolean {
  const nowMs = Date.now();
  const owner = readBrowserNetworkProxyOwner();
  if (owner?.pid === process.pid) {
    return isOwnOwnerLeaseRenewalCurrent(owner, nowMs) || writeBrowserNetworkProxyOwnerLease(nowMs);
  }

  if (isActiveBrowserNetworkProxyOwner(owner, nowMs)) {
    return false;
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let lockFd: number | undefined;

    try {
      ensureBrowserNetworkProxyOwnerControlDirectory();
      lockFd = syncFs.openSync(BROWSER_NETWORK_PROXY_OWNER_LOCK_PATH, "wx");
      syncFs.writeFileSync(lockFd, `${process.pid}\n${new Date(nowMs).toISOString()}\n`, "utf8");
    } catch (error) {
      if (lockFd !== undefined) {
        closeFileDescriptor(lockFd);
      }

      if (isNodeErrorWithCode(error, "EEXIST")) {
        removeStaleBrowserNetworkProxyOwnerLock();
        continue;
      }

      return false;
    }

    try {
      const currentOwner = readBrowserNetworkProxyOwner();
      if (currentOwner?.pid !== process.pid && isActiveBrowserNetworkProxyOwner(currentOwner, nowMs)) {
        return false;
      }

      return writeBrowserNetworkProxyOwnerLease(nowMs);
    } finally {
      closeFileDescriptor(lockFd);
      try {
        syncFs.rmSync(BROWSER_NETWORK_PROXY_OWNER_LOCK_PATH, { force: true });
      } catch {
        // A stale lock will be removed by a later owner election attempt.
      }
    }
  }

  return false;
}

function releaseBrowserNetworkProxyOwnerLease(): void {
  const owner = readBrowserNetworkProxyOwner();
  if (owner?.pid !== process.pid) {
    return;
  }

  try {
    syncFs.rmSync(BROWSER_NETWORK_PROXY_OWNER_PATH, { force: true });
  } catch {
    // Stale owner leases expire naturally when another window refreshes routing.
  }
}

function readOwnerDocument(filePath: string): LogicalRouterOwnerDocument | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(syncFs.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }

  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }

  const owner = parsed as Partial<LogicalRouterOwnerDocument>;
  if (typeof owner.pid !== "number" || !Number.isInteger(owner.pid) || owner.pid <= 0) {
    return undefined;
  }
  if (typeof owner.updatedAt !== "string" || Number.isNaN(Date.parse(owner.updatedAt))) {
    return undefined;
  }

  return {
    pid: owner.pid,
    ...(typeof owner.focusPid === "number" && Number.isInteger(owner.focusPid) && owner.focusPid > 0
      ? { focusPid: owner.focusPid }
      : {}),
    ...(typeof owner.title === "string" && owner.title.trim().length > 0 ? { title: owner.title.trim() } : {}),
    ...(typeof owner.workspaceUri === "string" && owner.workspaceUri.trim().length > 0
      ? { workspaceUri: owner.workspaceUri.trim() }
      : {}),
    updatedAt: owner.updatedAt,
    ...(Array.isArray(owner.browserProxyEndpoints)
      ? { browserProxyEndpoints: owner.browserProxyEndpoints.filter(isBrowserProxyOwnerEndpoint) }
      : {}),
  };
}

function isBrowserProxyOwnerEndpoint(value: unknown): value is BrowserProxyOwnerEndpoint {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const endpoint = value as Partial<BrowserProxyOwnerEndpoint>;
  return (
    typeof endpoint.id === "string" &&
    typeof endpoint.networkId === "string" &&
    isTcpPort(endpoint.logicalPort ?? 0) &&
    isTcpPort(endpoint.listenPort ?? 0) &&
    (endpoint.publicHost === undefined || typeof endpoint.publicHost === "string") &&
    (endpoint.publicProtocol === "http" || endpoint.publicProtocol === "https")
  );
}

/** Reads only owner metadata that still names this exact browser endpoint. */
function findPublishedBrowserProxyEndpoint(
  owner: LogicalRouterOwnerDocument | undefined,
  desired: BrowserNetworkProxyEndpoint,
): BrowserProxyOwnerEndpoint | undefined {
  if (!isActiveBrowserNetworkProxyOwner(owner, Date.now())) {
    return undefined;
  }
  return owner?.browserProxyEndpoints?.find(
    (endpoint) =>
      endpoint.id === desired.id &&
      endpoint.networkId === desired.networkId &&
      endpoint.logicalPort === desired.logicalPort &&
      endpoint.publicHost === desired.publicHost &&
      endpoint.publicProtocol === (desired.publicProtocol ?? "http") &&
      desired.listenPorts.includes(endpoint.listenPort),
  );
}

function buildCurrentVsCodeWindowTitle(): string {
  const workspaceName = vscode.workspace.name?.trim();
  const folderName = vscode.workspace.workspaceFolders?.[0]?.name.trim();
  const title = workspaceName && workspaceName.length > 0 ? workspaceName : folderName;

  return title === undefined || title.length === 0 ? vscode.env.appName : `${title} - ${vscode.env.appName}`;
}

function buildCurrentVsCodeProjectUri(): string | undefined {
  return vscode.workspace.workspaceFile?.toString() ?? vscode.workspace.workspaceFolders?.[0]?.uri.toString();
}

function readBrowserNetworkProxyOwner(): LogicalRouterOwnerDocument | undefined {
  return readOwnerDocument(BROWSER_NETWORK_PROXY_OWNER_PATH);
}

function writeBrowserNetworkProxyOwnerLease(nowMs: number): boolean {
  try {
    ensureBrowserNetworkProxyOwnerControlDirectory();
    syncFs.writeFileSync(
      BROWSER_NETWORK_PROXY_OWNER_PATH,
      `${JSON.stringify({
        pid: process.pid,
        updatedAt: new Date(nowMs).toISOString(),
        ...(readBrowserNetworkProxyOwner()?.pid === process.pid
          ? { browserProxyEndpoints: readBrowserNetworkProxyOwner()?.browserProxyEndpoints ?? [] }
          : {}),
      })}\n`,
      "utf8",
    );
    return true;
  } catch {
    return false;
  }
}

function publishBrowserNetworkProxyOwnerEndpoints(
  browserNetworkProxy: BrowserNetworkProxyManager,
  endpoints: readonly BrowserNetworkProxyEndpoint[],
): void {
  const owner = readBrowserNetworkProxyOwner();
  if (owner?.pid !== process.pid) {
    return;
  }
  const activeEndpoints = endpoints.flatMap((endpoint) => {
    const active = browserNetworkProxy.get(endpoint.networkId, endpoint.logicalPort);
    if (active === undefined) {
      return [];
    }
    return [{
      id: active.id,
      networkId: active.networkId,
      logicalPort: active.logicalPort,
      listenPort: active.listenPort,
      ...(active.publicHost === undefined ? {} : { publicHost: active.publicHost }),
      publicProtocol: active.publicProtocol ?? "http",
    }];
  });
  try {
    syncFs.writeFileSync(
      BROWSER_NETWORK_PROXY_OWNER_PATH,
      `${JSON.stringify({ pid: process.pid, updatedAt: new Date().toISOString(), browserProxyEndpoints: activeEndpoints })}\n`,
      "utf8",
    );
  } catch {
    // A later reconciliation refreshes this advisory worker-read metadata.
  }
}

function isActiveBrowserNetworkProxyOwner(owner: LogicalRouterOwnerDocument | undefined, nowMs: number): boolean {
  if (owner === undefined) {
    return false;
  }

  if (nowMs - Date.parse(owner.updatedAt) >= BROWSER_NETWORK_PROXY_OWNER_LEASE_MS) {
    return false;
  }

  return isProcessAlive(owner.pid);
}

function removeStaleBrowserNetworkProxyOwnerLock(): void {
  try {
    const stats = syncFs.statSync(BROWSER_NETWORK_PROXY_OWNER_LOCK_PATH);
    if (Date.now() - stats.mtimeMs >= BROWSER_NETWORK_PROXY_OWNER_LOCK_STALE_MS) {
      syncFs.rmSync(BROWSER_NETWORK_PROXY_OWNER_LOCK_PATH, { force: true });
    }
  } catch {
    // Missing lock files are expected between owner election attempts.
  }
}

function ensureBrowserNetworkProxyOwnerControlDirectory(): void {
  syncFs.mkdirSync(path.dirname(BROWSER_NETWORK_PROXY_OWNER_PATH), { recursive: true });
}

function readLogicalRouterOwner(): LogicalRouterOwnerDocument | undefined {
  return readOwnerDocument(LOGICAL_ROUTER_OWNER_PATH);
}

function writeLogicalRouterOwnerLease(nowMs: number): boolean {
  try {
    ensureLogicalRouterOwnerControlDirectory();
    syncFs.writeFileSync(
      LOGICAL_ROUTER_OWNER_PATH,
      `${JSON.stringify({ pid: process.pid, updatedAt: new Date(nowMs).toISOString() })}\n`,
      "utf8",
    );
    return true;
  } catch {
    return false;
  }
}

function isActiveLogicalRouterOwner(owner: LogicalRouterOwnerDocument | undefined, nowMs: number): boolean {
  if (owner === undefined) {
    return false;
  }

  if (nowMs - Date.parse(owner.updatedAt) >= LOGICAL_ROUTER_OWNER_LEASE_MS) {
    return false;
  }

  return isProcessAlive(owner.pid);
}

function removeStaleLogicalRouterOwnerLock(): void {
  try {
    const stats = syncFs.statSync(LOGICAL_ROUTER_OWNER_LOCK_PATH);
    if (Date.now() - stats.mtimeMs >= LOGICAL_ROUTER_OWNER_LOCK_STALE_MS) {
      syncFs.rmSync(LOGICAL_ROUTER_OWNER_LOCK_PATH, { force: true });
    }
  } catch {
    // Missing lock files are expected between owner election attempts.
  }
}

function ensureLogicalRouterOwnerControlDirectory(): void {
  syncFs.mkdirSync(path.dirname(LOGICAL_ROUTER_OWNER_PATH), { recursive: true });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isNodeErrorWithCode(error, "ESRCH");
  }
}

/**
 * Serializes Docker/Podman background discovery across VS Code windows.
 * Container inspection is expensive on Docker Desktop, so memory-only throttles
 * still let each extension host wake Docker independently.
 */
function tryAcquireSharedBackgroundContainerRefreshSlot(intervalMs = BACKGROUND_CONTAINER_REFRESH_INTERVAL_MS): (() => void) | undefined {
  if (isSharedBackgroundContainerRefreshRecent(intervalMs)) {
    return undefined;
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let lockFd: number | undefined;

    try {
      lockFd = syncFs.openSync(BACKGROUND_CONTAINER_REFRESH_LOCK_PATH, "wx");
      syncFs.writeFileSync(lockFd, `${process.pid}\n${new Date().toISOString()}\n`, "utf8");
    } catch (error) {
      if (lockFd !== undefined) {
        closeFileDescriptor(lockFd);
      }

      if (isNodeErrorWithCode(error, "EEXIST")) {
        removeStaleSharedBackgroundContainerRefreshLock();
        continue;
      }

      return undefined;
    }

    const release = (writeStamp: boolean) => {
      if (writeStamp) {
        try {
          syncFs.writeFileSync(
            BACKGROUND_CONTAINER_REFRESH_STAMP_PATH,
            `${process.pid}\n${new Date().toISOString()}\n`,
            "utf8",
          );
        } catch {
          // The stamp only throttles background work; failed writes should not
          // block foreground attach or cleanup paths.
        }
      }

      closeFileDescriptor(lockFd);
      try {
        syncFs.rmSync(BACKGROUND_CONTAINER_REFRESH_LOCK_PATH, { force: true });
      } catch {
        // A stale lock will be removed on a later background pass.
      }
    };

    if (isSharedBackgroundContainerRefreshRecent(intervalMs)) {
      release(false);
      return undefined;
    }

    return () => release(true);
  }

  return undefined;
}

function isSharedBackgroundContainerRefreshRecent(intervalMs: number): boolean {
  try {
    const stats = syncFs.statSync(BACKGROUND_CONTAINER_REFRESH_STAMP_PATH);
    return Date.now() - stats.mtimeMs < intervalMs;
  } catch {
    return false;
  }
}

function removeStaleSharedBackgroundContainerRefreshLock(): void {
  try {
    const stats = syncFs.statSync(BACKGROUND_CONTAINER_REFRESH_LOCK_PATH);
    if (Date.now() - stats.mtimeMs >= BACKGROUND_CONTAINER_REFRESH_LOCK_STALE_MS) {
      syncFs.rmSync(BACKGROUND_CONTAINER_REFRESH_LOCK_PATH, { force: true });
    }
  } catch {
    // Missing lock files are expected between background refreshes.
  }
}

function closeFileDescriptor(fd: number | undefined): void {
  if (fd === undefined) {
    return;
  }

  try {
    syncFs.closeSync(fd);
  } catch {
    // The descriptor can already be closed during process teardown.
  }
}

function shellPatternLiteral(value: string): string {
  return value.replace(/([\\*?\[])/g, "\\$1");
}

function appleScriptString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

async function fileIsReadable(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, syncFs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** True when daemon route-table storage is readable and not close to reader-side TTL expiry. */
async function routeTableFileIsFresh(filePath: string, routeTableTtlMs = ROUTE_TABLE_TTL_MS): Promise<boolean> {
  try {
    const [text, stat] = await Promise.all([fs.readFile(filePath, "utf8"), fs.stat(filePath)]);
    const nowMs = Date.now();
    const refreshMarginMs = routeTableRefreshMarginMs(routeTableTtlMs);
    const parsed = JSON.parse(text) as { readonly expiresAtMs?: unknown };
    if (typeof parsed.expiresAtMs === "number" && Number.isFinite(parsed.expiresAtMs)) {
      return parsed.expiresAtMs - nowMs > refreshMarginMs;
    }

    return stat.mtimeMs + routeTableTtlMs - nowMs > refreshMarginMs;
  } catch {
    return false;
  }
}

const BASE_RUNTIMES: readonly NetworkRuntimeDescriptor[] = [
  {
    id: "local-proxy",
    name: "Local TCP Proxy (host exposure only)",
    kind: "proxy",
    capabilities: {
      supportsSameInternalPorts: false,
      supportsTerminalAttach: false,
      supportsHostExposure: true,
      requiresPrivilegedHelper: false,
      requiresContainerRuntime: false,
    },
  },
];
