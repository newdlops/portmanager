/**
 * Shared domain contracts for Port Manager.
 *
 * The file intentionally keeps framework-neutral types in one place so core,
 * platform, UI, and configuration modules can agree on the same vocabulary
 * without importing each other.
 */

export type ProcessStatus = "starting" | "running" | "stopped" | "error";

export type ScanDirection = "up" | "down" | "both";

export type PortRoutingMode = "nearest" | "hashed";

export type LoopbackAddressRoutingMode = "high-port" | "auto" | "loopback";

export type PortInjectionMode = "env" | "template" | "argument";

export type ProcessKillSignal = NodeJS.Signals | "SIGKILL" | "SIGTERM";

export type ProcessSource = "managed" | "registered" | "hooked" | "compose" | "detected" | "allocated";

export type PortProtocol = "tcp";

export type LogicalPortRouteDirection = "listen" | "send";

export type NetworkPortProtocol = "tcp" | "udp";

export type LogicalNetworkStatus = "creating" | "running" | "stopped" | "error";

export type TerminalAttachmentStatus = "attached" | "detached" | "error";

export type TerminalAttachmentMode = "isolated" | "logical";

export type VscodeWindowTerminalBindingStatus = "attached" | "error";

export type NetworkRuntimeKind = "container" | "linuxNamespace" | "nativeHelper" | "proxy";

export type HostPortExposureStatus = "opening" | "active" | "stopped" | "error";

export type HostAccessBindingStatus = "active" | "error";

export type ComposeAttachmentStatus = "attached" | "detached" | "error";

export type ContainerRuntimePreference = "auto" | "docker" | "podman";

export type ComposePortMutationMode = "clone" | "in-place" | "copy";

export type ControlPlaneRole = "owner" | "worker" | "unowned";

/**
 * A user-facing network scope where duplicated app-internal ports remain
 * meaningful. Runtime adapters decide whether this is backed by a container,
 * OS namespace, helper process, or proxy layer.
 */
export interface LogicalNetwork {
  /** Stable id used by terminal attachments and host exposure mappings. */
  readonly id: string;
  /** Human-readable name such as "A app" or "B app". */
  readonly name: string;
  /** Current lifecycle state reported by the selected runtime adapter. */
  readonly status: LogicalNetworkStatus;
  /** Runtime adapter kind responsible for enforcing the network behavior. */
  readonly runtimeKind: NetworkRuntimeKind;
  /** ISO timestamp from network creation. */
  readonly createdAt: string;
  /** Last runtime error or capability warning, if any. */
  readonly errorMessage?: string;
}

/**
 * Capability metadata keeps the UI honest about what an adapter can really do
 * on the current platform before a user expects same-port isolation to work.
 */
export interface NetworkRuntimeCapabilities {
  /** True when different networks can reuse internal ports without occupying host ports. */
  readonly supportsSameInternalPorts: boolean;
  /** True when a terminal can run inside the runtime's isolated socket namespace. */
  readonly supportsTerminalAttach: boolean;
  /** True when host ports can be exposed to network-internal ports. */
  readonly supportsHostExposure: boolean;
  /** True when privileged setup is required for this adapter. */
  readonly requiresPrivilegedHelper: boolean;
  /** True when Docker, Podman, Colima, or a similar runtime must be installed. */
  readonly requiresContainerRuntime: boolean;
}

export interface NetworkRuntimeDescriptor {
  /** Stable adapter id used in settings and stored network rows. */
  readonly id: string;
  /** Display name shown in runtime selection UI. */
  readonly name: string;
  /** Adapter implementation family. */
  readonly kind: NetworkRuntimeKind;
  /** Platform-specific behavior exposed to planning and UI layers. */
  readonly capabilities: NetworkRuntimeCapabilities;
}

/**
 * A terminal candidate discovered from VS Code or the OS process table.
 * Discovery is best-effort because terminals, shells, and permissions differ
 * significantly across platforms.
 */
export interface TerminalCandidate {
  /** PID of the shell or root terminal process that can be selected. */
  readonly pid: number;
  /** Parent process id when known from the platform scanner. */
  readonly parentPid?: number;
  /** Process group id used on POSIX platforms when available. */
  readonly processGroupId?: number;
  /** Terminal device path or Windows console/session identifier when known. */
  readonly terminalId?: string;
  /** User-visible terminal window/tab title when the platform exposes it. */
  readonly windowTitle?: string;
  /** Shell or terminal display name. */
  readonly name: string;
  /** Full command line when the platform exposes it. */
  readonly command?: string;
  /** Working directory when known. */
  readonly cwd?: string;
  /** True when this candidate came from VS Code's integrated terminal API. */
  readonly vscodeTerminal: boolean;
}

/**
 * User-facing terminal window/session grouped from one or more shell process
 * candidates. The UI selects windows first, while runtime adapters can still
 * use the root PID or process group underneath.
 */
export interface TerminalWindow {
  /** Stable id derived from VS Code terminal identity, tty, or process group. */
  readonly id: string;
  /** Short user-facing label for the terminal window or session. */
  readonly title: string;
  /** Whether this window was discovered through VS Code or the OS table. */
  readonly source: "vscode" | "os";
  /** Terminal device path or console/session id when available. */
  readonly terminalId?: string;
  /** Root shell PID selected for runtime attach attempts. */
  readonly rootPid: number;
  /** Process group id used on POSIX platforms when available. */
  readonly processGroupId?: number;
  /** Candidate shell/process PIDs grouped under this window. */
  readonly candidatePids: readonly number[];
  /** Number of terminal candidate processes grouped into this window. */
  readonly candidateCount: number;
  /** Representative command for diagnostics and tooltips. */
  readonly command?: string;
}

export interface TerminalAttachment {
  /** Stable attachment row id. */
  readonly id: string;
  /** Logical network that descendant processes should join. */
  readonly networkId: string;
  /** Shell attach generation id used to keep repeated network attaches in one tty distinct. */
  readonly terminalSessionId?: string;
  /** Selected terminal candidate root PID. */
  readonly rootPid: number;
  /** Process group used to apply runtime context where supported. */
  readonly processGroupId?: number;
  /** User-facing terminal window id selected for this attachment. */
  readonly terminalWindowId?: string;
  /** Title shown to the user when the terminal window was attached. */
  readonly terminalTitle?: string;
  /** Whether traffic is isolated. "logical" is retained only for legacy persisted rows. */
  readonly mode?: TerminalAttachmentMode;
  /** Current attachment lifecycle state. */
  readonly status: TerminalAttachmentStatus;
  /** ISO timestamp when the attachment was requested. */
  readonly attachedAt: string;
  /** Last attach failure or runtime warning, if any. */
  readonly errorMessage?: string;
}

/**
 * Current VS Code window/workspace routing default. Existing terminals receive
 * the same routing script best-effort; new terminals inherit the environment
 * through VS Code's terminal environment collection. The owning extension-host
 * PID is also labeled so window-owned host clients resolve to this network.
 */
export interface VscodeWindowTerminalBinding {
  /** Stable row id for the current VS Code workspace/window scope. */
  readonly id: string;
  /** Logical network injected into all new VS Code terminals in this window. */
  readonly networkId: string;
  /** Current lifecycle state for UI display. */
  readonly status: VscodeWindowTerminalBindingStatus;
  /** ISO timestamp when the window default was applied. */
  readonly attachedAt: string;
  /** Number of already-open VS Code terminals that accepted the routing script. */
  readonly injectedTerminalCount: number;
  /** Last attach failure or runtime warning, if any. */
  readonly errorMessage?: string;
}

export interface HostPortExposure {
  /** Stable exposure row id. */
  readonly id: string;
  /** Network that owns the target address and port. */
  readonly networkId: string;
  /** Host interface exposed to the user's browser or local clients. */
  readonly hostAddress: string;
  /** Host port chosen by the user. */
  readonly hostPort: number;
  /** Address inside the logical network. */
  readonly targetAddress: string;
  /** Port inside the logical network, for example 3004. */
  readonly targetPort: number;
  /** Transport protocol for the exposure. */
  readonly protocol: NetworkPortProtocol;
  /** Current host listener/proxy lifecycle state. */
  readonly status: HostPortExposureStatus;
  /** ISO timestamp when this exposure was requested. */
  readonly createdAt: string;
  /** Last bind/proxy failure, if any. */
  readonly errorMessage?: string;
}

export interface HostAccessBinding {
  /** Stable binding row id. */
  readonly id: string;
  /** Network whose attached terminal processes can use this host access rule. */
  readonly networkId: string;
  /** Network-local logical port that apps call, for example localhost:15432. */
  readonly logicalPort: number;
  /** Host-machine address the logical port should connect to. */
  readonly hostAddress: string;
  /** Host-machine TCP port reached from inside the logical network. */
  readonly hostPort: number;
  /** Transport protocol for the binding. */
  readonly protocol: NetworkPortProtocol;
  /** Current binding lifecycle state. */
  readonly status: HostAccessBindingStatus;
  /** ISO timestamp when this binding was requested. */
  readonly createdAt: string;
  /** Last binding error, if any. */
  readonly errorMessage?: string;
}

/**
 * One Docker Compose published port that is visible as a logical-network
 * local service. The compose-internal port stays inside Docker's service
 * network, while attached terminal clients keep using the public/logical port.
 */
export interface ComposePublishedPort {
  /** Compose service that owns the container-side listener. */
  readonly serviceName: string;
  /** Port used by attached logical-network clients. */
  readonly logicalPort: number;
  /** Host address where Docker published the service for Port Manager to reach. */
  readonly actualHostAddress: string;
  /** Host port where Docker published the service, often a hidden allocated port. */
  readonly actualHostPort: number;
  /** Compose-internal service port that Docker publishes from the container. */
  readonly containerPort: number;
  /** Transport protocol for the published endpoint. */
  readonly protocol: NetworkPortProtocol;
  /** Optional protocol/service label such as postgresql, mysql, redis, or http. */
  readonly protocolName?: string;
  /** Agent process row that writes this endpoint into route tables. */
  readonly processId?: string;
}

/**
 * Runtime mutation performed when a compose project is attached through the
 * UI. The original project is stopped after a hidden, network-scoped clone is
 * started, so the original host-published ports become available again.
 */
export interface ComposePortMutationState {
  /** Whether attach used a hidden clone or recreated the original project. */
  readonly mode: ComposePortMutationMode;
  /** Runtime CLI that owns both the original and hidden compose projects. */
  readonly runtime: "docker" | "podman";
  /** Compose project name discovered from the user's original running stack. */
  readonly originalProjectName: string;
  /** Network-scoped compose project name used for the hidden attached clone. */
  readonly attachedProjectName: string;
  /** Directory where compose commands should run when files are relative. */
  readonly workingDirectory?: string;
  /** Compose files used to recreate and later restore the project. */
  readonly composeFiles: readonly string[];
  /** Services intentionally moved into the hidden attached clone. */
  readonly services: readonly string[];
  /** Generated override file that replaces published ports with hidden ports. */
  readonly overrideFile: string;
  /** Host-published endpoints before attach stopped the original project. */
  readonly originalPorts: readonly ComposePublishedPort[];
  /** Hidden Docker-published endpoints routed inside the logical network. */
  readonly hiddenPorts: readonly ComposePublishedPort[];
  /** Container id/name rewrites from the original compose service to its clone. */
  readonly containerMappings?: readonly ComposeContainerMutationMapping[];
  /** Docker volume copies created for clone mode; preserved on detach. */
  readonly clonedVolumeNames?: readonly string[];
  /** Docker volume copies with the service and container mount path they protect. */
  readonly clonedVolumes?: readonly ComposeVolumeMutationMapping[];
}

export interface ComposeContainerMutationMapping {
  /** Compose service that owns both containers. */
  readonly serviceName: string;
  /** Full original container id before clone attach stopped it. */
  readonly originalContainerId: string;
  /** Original container name shown by Docker/Podman. */
  readonly originalContainerName: string;
  /** Full attached clone container id. */
  readonly attachedContainerId: string;
  /** Attached clone container name shown by Docker/Podman. */
  readonly attachedContainerName: string;
}

export interface ComposeVolumeMutationMapping {
  /** Compose service whose container mount was copied. */
  readonly serviceName: string;
  /** Original source type copied into the clone volume. */
  readonly sourceKind: "volume" | "bind";
  /** Original Docker volume name or host bind path copied into the clone volume. */
  readonly sourceName: string;
  /** New Docker volume name mounted into the hidden clone. */
  readonly targetVolumeName: string;
  /** Container-internal path where the cloned volume is mounted. */
  readonly containerPath: string;
  /** Whether the original mount was read-only. */
  readonly readOnly: boolean;
}

/**
 * Discovery metadata for a Port Manager-created hidden clone that is still
 * running after a non-destructive detach. Reattaching such a candidate should
 * restore clone routing state instead of treating the clone as a plain host
 * compose project.
 */
export interface PortManagerCloneCandidateMetadata {
  /** Compose project that was stopped when the hidden clone was first attached. */
  readonly originalProjectName: string;
  /** Running hidden compose project currently exposing random host ports. */
  readonly attachedProjectName: string;
  /** Original compose files without Port Manager's generated override. */
  readonly composeFiles: readonly string[];
  /** Generated override file used by the existing hidden clone. */
  readonly overrideFile: string;
  /** Best-effort original published endpoints recovered from runtime labels. */
  readonly originalPorts?: readonly ComposePublishedPort[];
  /** Container id/name rewrites from the original compose service to its clone. */
  readonly containerMappings?: readonly ComposeContainerMutationMapping[];
}

/**
 * A compose project attached to a logical network through host-published
 * service ports. These routes shadow same-number host ports while active and
 * disappear when the compose attachment is removed.
 */
export interface ComposeAttachment {
  /** Stable attachment row id. */
  readonly id: string;
  /** Logical network whose clients should see these compose endpoints. */
  readonly networkId: string;
  /** Compose project or stack name shown to users. */
  readonly projectName: string;
  /** Runtime CLI that owns this compose project when it was discovered. */
  readonly runtime?: "docker" | "podman";
  /** Compose files used to launch the project, when known. */
  readonly composeFiles: readonly string[];
  /** Original working directory where compose commands resolve relative files. */
  readonly workingDirectory?: string;
  /** Published service ports owned by this attachment. */
  readonly ports: readonly ComposePublishedPort[];
  /** Compose runtime mutation state used to restore the original project. */
  readonly mutation?: ComposePortMutationState;
  /** Current attachment lifecycle state. */
  readonly status: ComposeAttachmentStatus;
  /** ISO timestamp when this compose attachment was registered. */
  readonly attachedAt: string;
  /** Last registration or route maintenance error, if any. */
  readonly errorMessage?: string;
}

/**
 * A running container or compose service discovered from Docker/Podman. These
 * rows are transient UI candidates; attaching one creates a ComposeAttachment
 * with durable route rows.
 */
/**
 * The single logical network that host localhost clients with no network
 * identity (browsers, GUI tools, unattached shells) are routed to.
 */
export interface HostDefaultNetworkSelection {
  readonly networkId: string;
  /** `selected`: named by the setting. `sole-network`: implied because it is the only network. */
  readonly source: "selected" | "sole-network";
}

export interface BrokenContainer {
  /** Stable UI id derived from runtime and container id. */
  readonly id: string;
  /** Container runtime that reported the failure. */
  readonly runtime: "docker" | "podman";
  /** Full container id taken from the runtime error message. */
  readonly containerId: string;
  /** Container name from `inspect`, when the runtime could still read it. */
  readonly containerName?: string;
  /** Container state from `inspect`, for example `exited`. */
  readonly status?: string;
  /** Runtime error that made the container unlistable. */
  readonly reason: string;
}

export interface ContainerServiceCandidate {
  /** Stable UI id derived from runtime and container id. */
  readonly id: string;
  /** Container runtime that reported this candidate. */
  readonly runtime: "docker" | "podman";
  /** Container id from the runtime CLI. */
  readonly containerId: string;
  /** User-facing container name. */
  readonly containerName: string;
  /** Image name shown for diagnostics. */
  readonly image?: string;
  /** Runtime status text such as Up 2 minutes. */
  readonly status?: string;
  /** Compose project label when the container was started by compose. */
  readonly composeProject?: string;
  /** Compose service label when the container was started by compose. */
  readonly composeService?: string;
  /** Compose project working directory label, when the runtime exposes it. */
  readonly composeWorkingDirectory?: string;
  /** Compose file labels needed to recreate the project during attach. */
  readonly composeConfigFiles?: readonly string[];
  /** Metadata present when this candidate is a Port Manager hidden clone. */
  readonly portManagerClone?: PortManagerCloneCandidateMetadata;
  /** Host-published TCP service ports that can become logical routes. */
  readonly ports: readonly ComposePublishedPort[];
}

export interface NetworkSnapshot {
  /** Logical networks known to the current VS Code window. */
  readonly networks: readonly LogicalNetwork[];
  /** Latest best-effort terminal candidates from VS Code and the OS. */
  readonly terminalCandidates: readonly TerminalCandidate[];
  /** User-facing terminal windows grouped from terminal candidates. */
  readonly terminalWindows: readonly TerminalWindow[];
  /** Terminal-to-network attachment records. */
  readonly attachments: readonly TerminalAttachment[];
  /** Optional current VS Code window terminal default. */
  readonly vscodeWindowTerminalBinding?: VscodeWindowTerminalBinding;
  /** Host port bindings owned by Port Manager. */
  readonly exposures: readonly HostPortExposure[];
  /** Network-to-host port bindings visible from attached terminals. */
  readonly hostAccessBindings: readonly HostAccessBinding[];
  /** Compose project endpoints that shadow host ports inside logical networks. */
  readonly composeAttachments: readonly ComposeAttachment[];
  /** Latest Docker/Podman published-port candidates discovered for UI attach flows. */
  readonly containerServiceCandidates: readonly ContainerServiceCandidate[];
  /** Containers whose runtime metadata is corrupt, so `container ls -a` cannot list them. */
  readonly brokenContainers?: readonly BrokenContainer[];
  /** Network that answers host localhost clients carrying no network identity, when one applies. */
  readonly hostDefaultNetwork?: HostDefaultNetworkSelection;
  /** Runtime adapters available on this platform/build. */
  readonly runtimes: readonly NetworkRuntimeDescriptor[];
  /** Current VS Code window's relationship to the single automatic control-plane owner. */
  readonly controlPlane?: ControlPlaneStatus;
  /** ISO timestamp for this snapshot. */
  readonly updatedAt: string;
}

/**
 * Cross-window owner lease state for automatic routing work.
 *
 * The single owner runs Docker/Compose reconciliation, terminal marker polling,
 * generated route-file repair, and terminal env collection refresh. Other
 * windows render as workers and should only react to user commands.
 */
export interface ControlPlaneStatus {
  /** Role of this VS Code extension host in the cross-window control plane. */
  readonly role: ControlPlaneRole;
  /** PID of this VS Code extension host. */
  readonly currentPid: number;
  /** PID recorded in the active or recently stale owner lease, if any. */
  readonly ownerPid?: number;
  /** Best-known UI process PID to focus when another window asks for the owner. */
  readonly ownerFocusPid?: number;
  /** User-facing title for the elected owner window. */
  readonly ownerTitle?: string;
  /** Folder or workspace URI that can reopen the elected owner project. */
  readonly ownerWorkspaceUri?: string;
  /** True when the owner lease is fresh and its PID is still alive. */
  readonly ownerActive: boolean;
  /** Last owner lease renewal time. */
  readonly ownerUpdatedAt?: string;
  /** Time when the current owner lease becomes stealable without renewal. */
  readonly leaseExpiresAt?: string;
}

export interface TerminalCandidateProvider {
  /**
   * Lists terminal-like shell processes visible to the current user.
   * Implementations belong to platform or extension layers because discovery
   * reads OS process tables or VS Code terminal APIs.
   */
  list(options?: TerminalCandidateListOptions): Promise<readonly TerminalCandidate[]>;
}

export interface TerminalCandidateListOptions {
  /**
   * Allows a direct user action to query terminal applications for window/tab
   * titles. On macOS that query can open Automation authorization UI, so
   * background discovery must leave this disabled and reuse cached titles.
   */
  readonly allowPlatformAutomation?: boolean;
}

export type ExperimentalRouteOwnershipMode = "process" | "terminal-scope-listener" | "loopback-address-only";

export interface PortManagerSettings {
  /** Master switch used by command handlers before launching managed processes. */
  readonly enabled: boolean;
  /** Hostname used to build user-facing URLs for routed processes. */
  readonly defaultHost: string;
  /** Number of nearby candidate ports checked after the requested port is busy. */
  readonly scanRange: number;
  /** Direction used to build the candidate port sequence. */
  readonly scanDirection: ScanDirection;
  /** Routing policy used to choose the actual bind port. */
  readonly routingMode: PortRoutingMode;
  /**
   * Experimental ownership policy for hook-managed external routes.
   * "process" preserves the legacy PID-first behavior; terminal-scope-listener
   * lets listener state inside the same terminal scope survive PID churn, and
   * loopback-address-only also disables high-port remapping inside that scope.
   */
  readonly experimentalRouteOwnershipMode: ExperimentalRouteOwnershipMode;
  /** Whether terminal hooks should prefer per-network loopback IPs over high-port remapping. Legacy boolean setting. */
  readonly enableLoopbackAddressRouting?: boolean;
  /** Per-network loopback address policy. High-port keeps the original remapping behavior. */
  readonly loopbackAddressRoutingMode: LoopbackAddressRoutingMode;
  /** First TCP port in the deterministic hashed actual-port range. */
  readonly virtualPortRangeStart: number;
  /** Last TCP port in the deterministic hashed actual-port range. */
  readonly virtualPortRangeEnd: number;
  /** Common starting ports shown to the user by command prompts. */
  readonly preferredPorts: readonly number[];
  /** Ports whose protocol identity should not be auto-remapped by terminal hooks. */
  readonly fixedProtocolPorts: readonly number[];
  /** Host-local rendezvous ports whose bind/connect coordinates must remain on raw localhost. */
  readonly preservedListenPorts: readonly number[];
  /** Seconds before generated routing cache files are considered stale by native readers. */
  readonly routeTableTtlSeconds: number;
  /** Whether a newly launched routed URL should be opened automatically. */
  readonly autoOpenBrowser: boolean;
  /** Whether conflict routing should show an informational notification. */
  readonly showConflictNotification: boolean;
  /** Whether the extension should watch preferred ports even for external processes. */
  readonly watchPreferredPorts: boolean;
  /** Polling interval used by the preferred-port watcher. */
  readonly watchIntervalMs: number;
  /** Whether newly detected busy preferred ports should show a notification. */
  readonly notifyOnDetectedConflict: boolean;
  /** Whether the local agent should report every listening TCP port. */
  readonly monitorAllListeningPorts: boolean;
  /**
   * Whether the logical port gateway owns logical ports on localhost and routes
   * connections by source-process attribution. When off, routing falls back to
   * the in-process hook fast path only (no daemon-owned localhost listeners).
   */
  readonly logicalPortGateway: boolean;
  /**
   * Whether unattached terminals join the reserved global logical network
   * (fixed loopback 127.1.0.1) instead of living outside every network, leaving
   * 127.0.0.1/0.0.0.0 as daemon-owned ingress coordinates. Requires
   * loopback-address-only route ownership and the logical port gateway.
   */
  readonly globalNetwork: boolean;
  /**
   * EXPERIMENTAL, default off. When on, the daemon detects a network-scoped dev
   * server that escaped the preload through a version-manager/shell shim (bound
   * 0.0.0.0 unhooked) and asks a hooked ancestor to relaunch it hooked. This
   * KILLS and respawns the detected process, so it stays opt-in until validated.
   */
  readonly escapedServerRespawn: boolean;
  /** Whether terminal output should be scanned for bind/listen failures. */
  readonly detectTerminalListenFailures: boolean;
  /** Whether explicit terminal port commands should be offered daemon routing at start. */
  readonly routeTerminalCommandsOnStart: boolean;
  /** Signal used when stopping managed child processes. */
  readonly processKillSignal: ProcessKillSignal;
}

export interface ContainerRuntimeSettings {
  /** Preferred local container CLI. "auto" probes Docker first, then Podman. */
  readonly containerRuntime: ContainerRuntimePreference;
  /** Lightweight image used only to keep one network namespace holder alive. */
  readonly containerImage: string;
}

export interface ManagedProcess {
  /** Stable identifier used by commands and UI items even if a PID changes after restart. */
  readonly id: string;
  /** Operating system process identifier for the current child process. */
  readonly pid: number;
  /** Human-readable process name shown in the sidebar. */
  readonly name: string;
  /** Original command text entered by the user. */
  readonly command: string;
  /** Working directory used to launch or register the process. */
  readonly cwd: string;
  /** Logical network scope inherited from the terminal that launched the process. */
  readonly networkId?: string;
  /** Stable terminal attachment generation that produced hook-managed route metadata. */
  readonly terminalSessionId?: string;
  /** POSIX process group captured from the attached terminal, used as a generic scope hint. */
  readonly processGroupId?: number;
  /** Logical port requested by the user or launch profile. */
  readonly requestedPort: number;
  /** Actual TCP port assigned to the running process. */
  readonly actualPort: number;
  /** Current lifecycle state tracked by the registry. */
  readonly status: ProcessStatus;
  /** ISO timestamp for the first start or latest restart. */
  readonly startedAt: string;
  /** ISO timestamp set when the process exits or is stopped. */
  readonly stoppedAt?: string;
  /** User-facing URL derived from host and actual port. */
  readonly url?: string;
  /** Last error associated with this process, if any. */
  readonly errorMessage?: string;
  /** Origin of the registry entry, used to separate launched and detected processes. */
  readonly source?: ProcessSource;
}

export interface ProcessSnapshot {
  /** PID reported by a platform port query. */
  readonly pid?: number;
  /** Process executable or command name when available. */
  readonly name?: string;
  /** Full command line when the platform can provide it. */
  readonly command?: string;
}

export interface ListeningPort {
  /** Stable row id derived from protocol, address, port, and owning process. */
  readonly id: string;
  /** Network protocol monitored by the agent. */
  readonly protocol: PortProtocol;
  /** Local bind address reported by the operating system. */
  readonly localAddress: string;
  /** Local listening TCP port. */
  readonly port: number;
  /** PID that owns the listener when the OS exposes it. */
  readonly pid?: number;
  /** Process name that owns the listener when available. */
  readonly processName?: string;
  /** Full command or executable path when available. */
  readonly command?: string;
  /** Whether this listener belongs to an agent-launched process. */
  readonly source: "external" | "managed";
  /** ISO timestamp from the scan that produced this row. */
  readonly updatedAt: string;
}

export interface ListeningPortProvider {
  /**
   * Lists every local TCP listener the current user can inspect.
   * Implementations live in the platform layer because they execute OS tools.
   */
  list(): Promise<readonly ListeningPort[]>;
  /**
   * Lists visible listeners for one TCP port when the platform can narrow the OS
   * query. Callers use this on latency-sensitive route paths to avoid a global
   * listener table scan.
   */
  listByPort?(port: number): Promise<readonly ListeningPort[]>;
}

export interface EstablishedTcpConnection {
  /** Local endpoint address reported by the OS connection table. */
  readonly localAddress: string;
  /** Local TCP port reported by the OS connection table. */
  readonly localPort: number;
  /** Remote endpoint address reported by the OS connection table. */
  readonly remoteAddress: string;
  /** Remote TCP port reported by the OS connection table. */
  readonly remotePort: number;
}

export interface EstablishedTcpConnectionProvider {
  /**
   * Lists currently established TCP connections. The agent uses this only as a
   * liveness signal for route-cache refresh, not for process ownership.
   */
  list(): Promise<readonly EstablishedTcpConnection[]>;
}

export interface PortAvailability {
  /** Port that was checked. */
  readonly port: number;
  /** True when the extension can bind to the port on the requested host. */
  readonly available: boolean;
  /** Best-effort details about the current listener when the port is busy. */
  readonly owner?: ProcessSnapshot;
  /** Error captured while checking details; availability may still be known. */
  readonly errorMessage?: string;
}

export interface PortAvailabilityProvider {
  /**
   * Checks whether a local TCP port can be used by a managed process.
   * Implementations belong to the platform layer because they touch sockets
   * or OS commands.
   */
  check(port: number, host?: string): Promise<PortAvailability>;
}

export interface PortRoutingRequest {
  /** Port the application wants to use before conflict resolution. */
  readonly requestedPort: number;
  /** Host passed to the port availability provider. */
  readonly host: string;
  /** Maximum number of nearby ports to consider after the requested port. */
  readonly scanRange: number;
  /** Candidate generation policy for nearby ports. */
  readonly scanDirection: ScanDirection;
  /** Whether actual ports are chosen near the request or from a hashed virtual range. */
  readonly routingMode?: PortRoutingMode;
  /** Stable namespace used by hashed routing to isolate duplicate projects. */
  readonly routeScope?: string;
  /** First TCP port in the hashed actual-port range. */
  readonly virtualPortRangeStart?: number;
  /** Last TCP port in the hashed actual-port range. */
  readonly virtualPortRangeEnd?: number;
}

export interface PortRoutingDecision {
  /** Requested logical port. This value is never rewritten by routing. */
  readonly requestedPort: number;
  /** Actual port that should be injected into the launched process. */
  readonly actualPort: number;
  /** True when `actualPort` differs from the requested port. */
  readonly routed: boolean;
  /** Availability result for the requested port. */
  readonly requestedPortStatus: PortAvailability;
  /** Candidate ports checked after a conflict, in the order they were tested. */
  readonly checkedCandidates: readonly PortAvailability[];
  /** Routing policy that produced the decision. */
  readonly routingMode?: PortRoutingMode;
}

export interface LogicalPortRoute {
  /** Logical port the application code or user-facing workflow refers to. */
  readonly logicalPort: number;
  /** Actual OS listening port assigned by Port Manager. */
  readonly actualPort: number;
  /** Direction of this endpoint state: listener ownership or sender reservation. */
  readonly routeDirection?: LogicalPortRouteDirection;
  /** Host used for URLs and availability checks. */
  readonly host: string;
  /** Working directory that produced this route, used as a fallback scope when launcher metadata is missing. */
  readonly cwd?: string;
  /** Logical network scope this route belongs to, when allocated from an attached terminal. */
  readonly networkId?: string;
  /** Terminal attachment generation that owns this route when experimental scope ownership is enabled. */
  readonly terminalSessionId?: string;
  /** POSIX process group for the owning terminal scope, when available. */
  readonly processGroupId?: number;
  /** Process row that owns this mapping when known. */
  readonly processId?: string;
  /** Human-readable process name for route table displays and env payloads. */
  readonly processName?: string;
  /** Current lifecycle state of the owning process. */
  readonly status: ProcessStatus;
  /** Origin of the route row. */
  readonly source: ProcessSource;
}

export interface AgentAllocateRouteRequest {
  /** Optional display name for a process that will use this allocation. */
  readonly name?: string;
  /** Optional shell command shown in diagnostics and future UI surfaces. */
  readonly command?: string;
  /** Working directory used as the default hashed route scope. */
  readonly cwd: string;
  /** Requested logical port. */
  readonly requestedPort: number;
  /** Host used for scanning and URL generation. */
  readonly host: string;
  /** Host where a newly allocated actual port should bind; defaults to host. */
  readonly actualHost?: string;
  /** Logical network scope inherited from an attached terminal window. */
  readonly networkId?: string;
  /** Experimental route ownership mode supplied by terminal hooks. */
  readonly experimentalRouteOwnershipMode?: ExperimentalRouteOwnershipMode;
  /** Terminal attachment generation that requested this allocation. */
  readonly terminalSessionId?: string;
  /** POSIX process group of the attached terminal that requested this allocation. */
  readonly processGroupId?: number;
  /** Whether this allocation is preparing a listener bind or a sender connect. */
  readonly routeDirection?: LogicalPortRouteDirection;
  /** Number of nearby candidate ports checked after the requested port is busy. */
  readonly scanRange: number;
  /** Candidate generation policy used by the agent. */
  readonly scanDirection: ScanDirection;
  /** Routing policy used by the agent. */
  readonly routingMode?: PortRoutingMode;
  /** First TCP port in the hashed actual-port range. */
  readonly virtualPortRangeStart?: number;
  /** Last TCP port in the hashed actual-port range. */
  readonly virtualPortRangeEnd?: number;
}

export interface PortRouteAllocation {
  /** Short-lived id used to release or replace the pending route; empty when reusing an active route. */
  readonly allocationId: string;
  /** Requested logical port. */
  readonly requestedPort: number;
  /** Actual TCP port assigned by the daemon. */
  readonly actualPort: number;
  /** Host associated with the route. */
  readonly host: string;
  /** True when the assigned actual port differs from the logical port. */
  readonly routed: boolean;
  /** Current logical routes plus this pending allocation. */
  readonly logicalRoutes: readonly LogicalPortRoute[];
  /** Path to the daemon-maintained dynamic route table. */
  readonly logicalRoutesFile: string;
  /** Expiration timestamp for the pending route if the client never registers. */
  readonly expiresAt: string;
}

export type AgentDaemonState = "starting" | "running" | "disconnected" | "error";
export type AgentDaemonVersionStatus = "current" | "stale" | "unknown";

export interface AgentDaemonStatus {
  /** Protocol boundary required before connecting a security broker. Absent on older daemons. */
  readonly controllerAuthorizationVersion?: number;
  /** True only when workload requests authenticate the connection's kernel PID. */
  readonly authenticatesNetworkPeers?: boolean;
  /** Native daemon can acknowledge and resolve controller-origin PID/birth scope. */
  readonly authenticatesProcessScopes?: boolean;
  /** Query subprocesses use system tools and a minimal environment. */
  readonly trustedQueryTools?: boolean;
  /** Current extension-side view of the local daemon lifecycle. */
  readonly status: AgentDaemonState;
  /** PID of the single local agent process when connected. */
  readonly pid: number;
  /** ISO timestamp from daemon startup when known. */
  readonly startedAt?: string;
  /** ISO timestamp when the snapshot/status was produced. */
  readonly updatedAt: string;
  /** Dynamic route table JSON file path shared with managed processes. */
  readonly routeTablePath?: string;
  /** Compiled agent entrypoint path for detecting stale daemons after extension updates. */
  readonly agentMainPath?: string;
  /** Package version reported by the running daemon build. */
  readonly version?: string;
  /** Current extension package version expected by the client. */
  readonly expectedVersion?: string;
  /** Current extension's expected agent entrypoint, when known by the client. */
  readonly expectedAgentMainPath?: string;
  /** Whether the connected daemon matches the active extension build. */
  readonly versionStatus?: AgentDaemonVersionStatus;
  /** True when commands should restart the daemon before new terminal attaches. */
  readonly restartRequired?: boolean;
  /** Number of raw OS listeners in the latest daemon scan. */
  readonly listenerCount: number;
  /** Number of active logical route rows in the latest daemon snapshot. */
  readonly routeCount: number;
  /** Whether the daemon is scanning the OS listening table, not only managed rows. */
  readonly monitoringAllListeners: boolean;
  /** True when the daemon-owned browser DNS responder is bound. Absent on older daemons. */
  readonly browserDnsRunning?: boolean;
  /** UDP port of the daemon-owned browser DNS responder. */
  readonly browserDnsPort?: number;
  /** Last browser DNS bind/socket error reported by the daemon. */
  readonly browserDnsError?: string;
  /** Last daemon or connection error if known. */
  readonly errorMessage?: string;
}

export interface AgentBrowserDnsSyncResult {
  /** Local client deliberately stopped; background publication must not auto-start or retry it. */
  readonly suspended?: boolean;
  /** False means the daemon rejected a stale or unverifiable full replacement. */
  readonly applied?: boolean;
  /** True when the daemon-owned browser DNS responder is bound after the sync. */
  readonly running: boolean;
  /** UDP port the responder is bound to (or configured to bind). */
  readonly port: number;
  /** Bind/socket error preventing the responder from running, if any. */
  readonly error?: string;
}

export interface ProcessLaunchRequest {
  /** Human-readable name shown in the sidebar; defaults to command when omitted. */
  readonly name?: string;
  /** Shell command entered by the user. */
  readonly command: string;
  /** Working directory for the managed process. */
  readonly cwd: string;
  /** Logical port requested by the user. */
  readonly requestedPort: number;
  /** Host used to build URLs and check local availability. */
  readonly host: string;
  /** Actual port chosen by the routing service. */
  readonly actualPort: number;
  /** How the actual port should be communicated to the process. */
  readonly injectionMode: PortInjectionMode;
  /** Current logical routing table made available to the launched process. */
  readonly logicalRoutes?: readonly LogicalPortRoute[];
  /** Path to the dynamic JSON route table maintained by the local agent. */
  readonly logicalRoutesFile?: string;
}

export interface ProcessLaunchResult {
  /** PID returned by the child process launcher. */
  readonly pid: number;
  /** Original command after template expansion, if any. */
  readonly command: string;
}

export interface ProcessLauncher {
  /**
   * Starts a managed child process. The launcher owns low-level process
   * mechanics; registry state is handled by the core layer.
   */
  launch(request: ProcessLaunchRequest): Promise<ProcessLaunchResult>;
  /**
   * Attempts to stop a process that was started by this launcher. External
   * processes may not be known to the launcher.
   */
  stop(pid: number, signal: ProcessKillSignal): Promise<void>;
  /** Registers a callback for process exit events observed by the launcher. */
  onExit(listener: (pid: number, exitCode: number | null, signal: NodeJS.Signals | null) => void): DisposableLike;
}

export interface RegisteredProcessInput {
  /** PID for an already running process that should appear in the sidebar. */
  readonly pid: number;
  /** Display name for the registered external process. */
  readonly name: string;
  /** Command line if known. */
  readonly command: string;
  /** Working directory if known. */
  readonly cwd: string;
  /** Logical port associated with the external process. */
  readonly requestedPort: number;
  /** Actual port currently used by the external process. */
  readonly actualPort: number;
  /** Host used to build the user-facing URL. */
  readonly host: string;
  /** Logical network scope inherited from an attached terminal window. */
  readonly networkId?: string;
  /** Experimental route ownership mode supplied by terminal hooks. */
  readonly experimentalRouteOwnershipMode?: ExperimentalRouteOwnershipMode;
  /** Terminal attachment generation that produced this route registration. */
  readonly terminalSessionId?: string;
  /** POSIX process group of the attached terminal that produced this route registration. */
  readonly processGroupId?: number;
  /** Optional pending route allocation that this running process consumes. */
  readonly allocationId?: string;
  /** Registration origin; hook and compose rows are managed by listener state. */
  readonly source?: "registered" | "hooked" | "compose";
}

export interface HookRouteRecoveryProvider {
  /**
   * Reconstructs a hook-owned route for a live OS listener after the agent has
   * restarted and lost its in-memory registry. Implementations belong to the
   * platform layer because they inspect another process's command line,
   * environment, or working directory.
   */
  recoverHookRoute(listener: ListeningPort): Promise<RegisteredProcessInput | undefined>;
}

export interface ManagedProcessStartInput {
  /** User-facing process name. */
  readonly name: string;
  /** Original command text entered by the user. */
  readonly command: string;
  /** Working directory for the process. */
  readonly cwd: string;
  /** Requested logical port. */
  readonly requestedPort: number;
  /** Host used for scanning and URL generation. */
  readonly host: string;
  /** Port injection strategy selected by command handlers. */
  readonly injectionMode: PortInjectionMode;
}

export interface AgentStartManagedProcessRequest extends ManagedProcessStartInput {
  /** Number of nearby candidate ports checked after the requested port is busy. */
  readonly scanRange: number;
  /** Candidate generation policy used by the agent. */
  readonly scanDirection: ScanDirection;
  /** Routing policy used by the agent. */
  readonly routingMode?: PortRoutingMode;
  /** First TCP port in the hashed actual-port range. */
  readonly virtualPortRangeStart?: number;
  /** Last TCP port in the hashed actual-port range. */
  readonly virtualPortRangeEnd?: number;
}

export interface AgentSnapshot {
  /** PID of the single local agent process serving this snapshot. */
  readonly agentPid: number;
  /** Daemon lifecycle and monitoring metadata for UI/status surfaces. */
  readonly daemon: AgentDaemonStatus;
  /** Combined view rows for managed, registered, and externally detected ports. */
  readonly processes: readonly ManagedProcess[];
  /** Raw listening TCP ports observed by the agent. */
  readonly listeners: readonly ListeningPort[];
  /** Active logical-port to actual-port mappings known to the agent. */
  readonly routes: readonly LogicalPortRoute[];
  /** ISO timestamp for this snapshot. */
  readonly updatedAt: string;
}

export interface BrowserDnsResolverRecordStatus {
  /** Logical network id that owns this alias. */
  readonly networkId: string;
  /** User-facing logical network name used to derive hostname. */
  readonly networkName: string;
  /** Single-label browser hostname derived from a logical network name. */
  readonly hostname: string;
  /** Dotted browser hostname kept for compatibility with previous browser aliases. */
  readonly secureHostname: string;
  /** Per-network loopback address returned by the local DNS responder. */
  readonly address: string;
  /** True when both the resolver file and loopback alias are ready for browser traffic. */
  readonly configured: boolean;
  /** True when macOS resolver configuration points this hostname at Port Manager DNS. */
  readonly resolverConfigured: boolean;
  /** True when macOS can bind/connect the DNS-returned loopback address on lo0. */
  readonly loopbackAliasConfigured: boolean;
  /** True when /etc/hosts contains the exact single-label hostname entry. */
  readonly hostsConfigured: boolean;
  /** True when Port Manager has a trusted dev TLS certificate for this alias set. */
  readonly tlsConfigured: boolean;
  /** True when the dev TLS certificate needs renewal for this alias (expired, expiring, or hostname missing). */
  readonly tlsStale: boolean;
  /** Human-readable TLS state used by diagnostics rows, e.g. "expires in 12 days". */
  readonly tlsStatusDetail?: string;
  /** Browser-visible port routes currently known for this alias. */
  readonly routes: readonly BrowserDnsAliasRouteStatus[];
}

export interface BrowserDnsAliasRouteStatus {
  /** Browser-facing URL users should type, including the http scheme. */
  readonly url: string;
  /** Logical web port requested by the development server. */
  readonly logicalPort: number;
  /** Loopback address and port where the browser isolation proxy listens. */
  readonly proxyHost: string;
  readonly proxyPort: number;
  /** True when the proxy listener is already active. */
  readonly proxyActive: boolean;
  /** Current upstream host and port selected from the logical route table. */
  readonly upstreamHost?: string;
  readonly upstreamPort?: number;
  /** Process label used to explain which server owns this browser route. */
  readonly processName: string;
}

export interface BrowserDnsResolverStatus {
  /** True when the host OS supports /etc/resolver single-label routing. */
  readonly supported: boolean;
  /** True when the local UDP DNS responder is currently bound. */
  readonly dnsRunning: boolean;
  /** UDP port used by the local DNS responder. */
  readonly dnsPort: number;
  /** Resolver rows that can be installed for unique network names. */
  readonly records: readonly BrowserDnsResolverRecordStatus[];
  /** Number of resolver rows already installed. */
  readonly installedCount: number;
  /** Number of resolver rows missing or pointing somewhere else. */
  readonly missingCount: number;
  /** Number of aliases whose dev TLS certificate needs renewal. */
  readonly tlsStaleCount: number;
  /** Actual macOS Keychain verification, not merely certificate file presence. */
  readonly tlsTrustState: "checking" | "trusted" | "untrusted" | "unsupported";
  /** Actionable Keychain verification detail when trust is pending or failed. */
  readonly tlsTrustDetail?: string;
  /** Expiry instant of the current dev TLS leaf certificate, when readable. */
  readonly tlsValidTo?: string;
}

export interface DisposableLike {
  /** Releases event subscriptions or low-level handles. */
  dispose(): void;
}
