import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  findRemovedComposeServices,
  pruneComposeMutationServices,
  type ComposeServicePruneResult,
} from "../../core/networks/compose-service-pruning";
import type {
  ComposeContainerMutationMapping,
  ComposePortMutationMode,
  ComposePortMutationState,
  ComposePublishedPort,
  ComposeVolumeMutationMapping,
  ContainerServiceCandidate,
} from "../../shared/types";
import {
  isPathInsideWorkspace,
  remapWorkspacePath,
  type WorkspacePathMapping,
} from "../../shared/workspace-path";
import { devLog, devLogEnabled } from "../dev-log";
import type { ContainerCommandResult, ContainerCommandRunner } from "./container-runtime";
import { mergeComposeContainerMappingLineage } from "./compose-container-mappings";
import {
  mergeRuntimeContainerRowsWithInspectNames,
  parseContainerRows,
  parseRuntimeContainerRow,
  type RuntimeContainerRow,
} from "./container-service-discovery";

/**
 * Rehomes a Compose service set into a hidden, network-scoped project.
 *
 * Docker publish rules are immutable for a running container, so attach cannot
 * truly hide a published port by editing Port Manager route tables alone. This
 * adapter creates a temporary compose override that replaces service `ports`
 * with Docker-allocated localhost ports, starts a hidden clone under a project
 * name derived from the logical network. Only services that own selected host
 * ports are stopped in the original project; already-running internal services
 * are cloned into the hidden project so brokers and caches stay network-local.
 */

const COMPOSE_TIMEOUT_MS = 60_000;
const LIST_TIMEOUT_MS = 5_000;
// Docker Desktop can take multiple seconds to materialize inspect metadata for
// a compose project, especially when several containers are inspected together.
const INSPECT_TIMEOUT_MS = 30_000;
const VOLUME_COPY_TIMEOUT_MS = 120_000;
const HIDDEN_PORT_DISCOVERY_ATTEMPTS = 8;
const HIDDEN_PORT_DISCOVERY_DELAY_MS = 250;
const VOLUME_COPY_IMAGE = "alpine:3.20";
/** Stdout marker the volume copy script prints for each source entry it had to skip. */
const VOLUME_COPY_SKIPPED_PREFIX = "portmanager-copy-skipped: ";
const DEFAULT_COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

export interface ComposePublishMutationInput {
  /** Clone creates a network-scoped project; in-place recreates the original project. */
  readonly mode?: ComposePortMutationMode;
  /** Explicit operator confirmation for cloning services that look stateful. */
  readonly allowStatefulClone?: boolean;
  /** Optional exact Compose project name for the hidden clone. */
  readonly attachedProjectName?: string;
  /** Runtime CLI that owns the source compose project. */
  readonly runtime: "docker" | "podman";
  /** Logical network name used as the leading segment of the hidden project. */
  readonly networkName: string;
  /** Stable logical network identity used to separate copied networks with the same display name. */
  readonly networkId?: string;
  /** Host interface used for hidden Docker/Podman published ports. */
  readonly hiddenHostAddress?: string;
  /** Keep Docker's host-published port equal to the logical port on the hidden loopback host. */
  readonly preservePublishedHostPorts?: boolean;
  /** Compose project that currently publishes the host ports. */
  readonly originalProjectName: string;
  /** Directory where compose should resolve relative paths and defaults. */
  readonly workingDirectory?: string;
  /** Compose files discovered from runtime labels or user input. */
  readonly composeFiles?: readonly string[];
  /** Previous clone mapping lineage that must continue to route into this new clone. */
  readonly sourceContainerMappings?: readonly ComposeContainerMutationMapping[];
  /** Existing clone volumes that should be treated as the data source when copying a hidden project. */
  readonly sourceClonedVolumes?: readonly ComposeVolumeMutationMapping[];
  /** Rebase repository-owned bind mounts when a clone targets another Git worktree. */
  readonly workspacePathMapping?: WorkspacePathMapping;
  /** Copy every defined service into the hidden project, including stopped/no-port services. */
  readonly copyStoppedServices?: boolean;
  /** Published endpoints selected for attach. */
  readonly ports: readonly ComposePublishedPort[];
}

export interface ComposePublishMutationResult {
  /** Same logical ports as input, but pointing at Docker's hidden host ports. */
  readonly ports: readonly ComposePublishedPort[];
  /** Durable state required to restore the original compose project. */
  readonly state: ComposePortMutationState;
}

export interface ComposeHiddenPortsRestoreOptions {
  /** Rewrite readable override YAML instead of trusting the previous contents. */
  readonly force?: boolean;
  /** Recover generated overrides into this extension host's current storage directory. */
  readonly recoverToStorageDirectory?: boolean;
  /** Override persisted state inference when current settings require a different publish model. */
  readonly preservePublishedHostPorts?: boolean;
}

export interface ComposePublishMutatorOptions {
  /** Directory where generated compose override files are stored. */
  readonly storageDirectory: string;
  /** Injected command runner used by unit tests to avoid real Docker calls. */
  readonly runCommand: ContainerCommandRunner;
}

interface ComposeCommandContext {
  readonly runtime: "docker" | "podman";
  readonly projectName: string;
  readonly workingDirectory?: string;
  readonly composeFiles: readonly string[];
}

interface ComposeServiceContainer {
  readonly id: string;
  readonly name: string;
  readonly serviceName: string;
  readonly status?: string;
  readonly hasPublishedPorts: boolean;
  /** True when the container appears in the runtime's running-only list. */
  readonly isRunning: boolean;
}

interface ComposeServiceContainerList {
  readonly containers: readonly ComposeServiceContainer[];
  readonly inspectedRows: readonly RuntimeContainerInspectRow[];
}

interface ComposeServiceContainerListOptions {
  /** Include stopped/created containers so copy mode preserves dormant services. */
  readonly includeStopped?: boolean;
  /** Compose project label used to keep Docker/Podman list and inspect work scoped. */
  readonly composeProjectName?: string;
  /** Optional service label set used after runtime listing to avoid inspecting unrelated services. */
  readonly composeServices?: readonly string[];
}

interface HiddenPortResolutionOptions {
  /**
   * Copy/rename flows may intentionally create services that are not running
   * yet. Running containers are still preferred; stopped rows are only a final
   * fallback so Docker's control-plane lag does not fail a valid copy.
   */
  readonly includeStoppedFallback?: boolean;
}

interface RuntimeContainerInspectRow {
  readonly ID?: string;
  readonly Id?: string;
  readonly Name?: string;
  readonly Config?: {
    readonly Labels?: Record<string, string>;
    readonly ExposedPorts?: Record<string, unknown>;
  };
  readonly Mounts?: readonly RuntimeContainerMount[];
}

interface RuntimeContainerMount {
  readonly Type?: string;
  readonly Name?: string;
  readonly Source?: string;
  readonly Destination?: string;
  readonly RW?: boolean;
}

interface ComposeConfigService {
  readonly volumes?: readonly ComposeConfigMount[];
}

interface ComposeConfigMount {
  readonly type?: string;
  readonly source?: string;
  readonly target?: string;
  readonly read_only?: boolean;
  readonly readOnly?: boolean;
}

interface ComposeConfigVolumeDefinition {
  readonly name?: string;
  readonly external?: boolean | {
    readonly name?: string;
  };
}

interface RuntimeNameReservations {
  /** Docker/Podman container names are global and block explicit clone names. */
  readonly containerNames: ReadonlySet<string>;
  /** Compose project names already materialized in the runtime, even if their override file was deleted. */
  readonly composeProjectNames: ReadonlySet<string>;
  /** Per-name ownership lets restore distinguish this hidden project from an unrelated collision. */
  readonly containersByName: ReadonlyMap<string, readonly RuntimeContainerReservation[]>;
}

interface RuntimeContainerReservation {
  readonly id: string;
  readonly name: string;
  readonly composeProjectName?: string;
  readonly composeServiceName?: string;
}

type ComposeServiceMount = ComposeVolumeMount | ComposeBindMount | ComposeTmpfsMount;

interface ComposeVolumeMount {
  readonly type: "volume";
  readonly sourceKey: string;
  readonly volumeName: string;
  readonly originalVolumeName: string;
  readonly target: string;
  readonly readOnly: boolean;
  readonly sourceContainerId?: string;
}

interface ComposeBindMount {
  readonly type: "bind";
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
  readonly sourceContainerId?: string;
}

interface ComposeTmpfsMount {
  readonly type: "tmpfs";
  readonly target: string;
  readonly readOnly: boolean;
}

interface VolumeClonePlan {
  readonly sourceKind: "volume" | "bind";
  readonly sourceName: string;
  readonly targetVolumeName: string;
  readonly containerPath: string;
  readonly sourceContainerId?: string;
}

interface VolumeCloneMapping {
  readonly serviceName: string;
  readonly sourceKind: "volume" | "bind";
  readonly sourceName: string;
  readonly targetVolumeName: string;
  readonly containerPath: string;
  readonly readOnly: boolean;
}

interface ComposeMutationLogPlan {
  readonly mode: ComposePortMutationMode;
  readonly runtime: "docker" | "podman";
  readonly originalProjectName: string;
  readonly attachedProjectName: string;
  readonly workingDirectory?: string;
  readonly composeFiles: readonly string[];
  readonly overrideFile: string;
  readonly requestedServices: readonly string[];
  readonly availableServices: readonly string[];
  readonly routeServices: readonly string[];
  readonly activeHiddenServices: readonly string[];
  readonly lifecycleServices: readonly string[];
  readonly disabledOverrideServices: readonly string[];
  readonly ports: readonly ComposePublishedPort[];
  readonly originalContainers: readonly ComposeServiceContainer[];
  readonly volumeClones: readonly VolumeClonePlan[];
  readonly volumeMappings: readonly VolumeCloneMapping[];
}

interface RuntimePublishedPortConflict {
  readonly requested: ComposePublishedPort;
  readonly hostAddress: string;
  readonly hostPort: number;
  readonly containerName?: string;
  readonly composeProject?: string;
  readonly composeService?: string;
  readonly portsText: string;
}

interface RuntimePublishedPortConflictOptions {
  readonly attachedProjectName: string;
  readonly hiddenHostAddress: string;
  readonly originalProjectName: string;
  readonly ignoredOriginalServices: ReadonlySet<string>;
}

interface RuntimePublishedPort {
  readonly hostAddress: string;
  readonly hostPort: number;
  readonly containerPort: number;
  readonly protocol: string;
}

/**
 * Low-level adapter for mutating Docker/Podman Compose projects.
 *
 * The extension service decides whether a candidate should be mutated. This
 * class only knows how to perform and later undo the Compose CLI operations.
 */
export class ComposePublishMutator {
  /** Directory that survives VS Code restarts so restore can reuse overrides. */
  private readonly storageDirectory: string;

  /** Low-level container runtime command runner. */
  private readonly runCommand: ContainerCommandRunner;

  /** Monotonic id that ties dev-log start/end/fail rows for one runtime command. */
  private commandSequence = 0;

  constructor(options: ComposePublishMutatorOptions) {
    this.storageDirectory = options.storageDirectory;
    this.runCommand = async (executable, args, commandOptions) =>
      this.runLoggedCommand(options.runCommand, executable, args, commandOptions);
  }

  /**
   * Wraps the runtime adapter with opt-in dev logging.
   *
   * Compose failures often collapse several container/volume steps into one CLI
   * error. Logging every runtime command with a stable id gives the shared
   * dev-log enough context to reconstruct the exact failure sequence without
   * changing normal behavior when PORT_MANAGER_DEV_LOG is unset.
   */
  private async runLoggedCommand(
    runner: ContainerCommandRunner,
    executable: string,
    args: readonly string[],
    commandOptions?: { readonly timeoutMs?: number; readonly cwd?: string },
  ): Promise<ContainerCommandResult> {
    if (!devLogEnabled()) {
      return commandOptions === undefined ? runner(executable, args) : runner(executable, args, commandOptions);
    }

    const options = commandOptions ?? {};
    const commandId = ++this.commandSequence;
    const startedAt = Date.now();
    devLog(
      "ts-compose",
      `cmd#${commandId} start ${formatCommandOptionsForLog(options)} argv=${formatCommandForLog(executable, args)}`,
    );

    try {
      const result = commandOptions === undefined ? await runner(executable, args) : await runner(executable, args, commandOptions);
      devLog(
        "ts-compose",
        `cmd#${commandId} ok durationMs=${Date.now() - startedAt} ${formatCommandResultSummaryForLog(result)}`,
      );
      return result;
    } catch (error) {
      devLog(
        "ts-compose",
        `cmd#${commandId} fail durationMs=${Date.now() - startedAt} error=${sanitizeLogText(formatUnknownError(error), 16_000)}`,
      );
      throw error;
    }
  }

  /** Starts a hidden attached clone and stops the original published services. */
  async hidePublishedPorts(input: ComposePublishMutationInput): Promise<ComposePublishMutationResult> {
    if (input.ports.length === 0) {
      throw new Error("At least one compose published port is required.");
    }

    const mode = input.mode ?? "clone";
    const createsHiddenProject = mode === "clone" || mode === "copy";
    if (!createsHiddenProject && input.attachedProjectName !== undefined && input.attachedProjectName.trim().length > 0) {
      throw new Error("Custom Compose project names are only supported for clone or copy attach.");
    }
    const requestedProjectName = assertNonEmptyString(input.originalProjectName, "Compose project name");
    const requestedAttachedProjectName =
      createsHiddenProject ? parseRequestedComposeProjectName(input.attachedProjectName) : undefined;
    const resolvedComposeFiles = await this.resolveComposeFiles(input.workingDirectory, input.composeFiles ?? []);
    const originalProjectName = requestedProjectName;
    const composeFiles = this.removeGeneratedOverrideFiles(resolvedComposeFiles);
    if (composeFiles.length === 0) {
      throw new Error("Compose attach needs the original compose files; generated Port Manager overrides cannot be used alone.");
    }
    const attachedProjectSourceName =
      createsHiddenProject
        ? await this.resolveAttachedProjectSourceName(requestedProjectName, input.workingDirectory, composeFiles)
        : originalProjectName;
    const requestedServices = uniqueStrings(input.ports.map((port) => port.serviceName));

    const originalContext: ComposeCommandContext = {
      runtime: input.runtime,
      projectName: originalProjectName,
      workingDirectory: input.workingDirectory,
      composeFiles,
    };

    const serviceContainerNameSot =
      createsHiddenProject ? await readComposeServiceContainerNames(composeFiles) : new Map<string, string>();
    const configuredContainerNameServices = [...serviceContainerNameSot.keys()];
    const definedServices = await this.listDefinedComposeServices(originalContext);
    const copyStoppedServices = createsHiddenProject && input.copyStoppedServices === true;
    const existingServices =
      copyStoppedServices
        ? await this.listExistingComposeServices(originalContext).catch(() => [])
        : [];
    const availableServices = uniqueStrings([...definedServices, ...existingServices, ...configuredContainerNameServices]);
    const requestedRouteServices = this.filterAvailableComposeServices(
      originalContext.projectName,
      requestedServices,
      availableServices,
    );
    const overrideServices = createsHiddenProject
      ? uniqueStrings([...definedServices, ...configuredContainerNameServices])
      : requestedRouteServices;
    const originalContainerServices = createsHiddenProject
      ? copyStoppedServices
        ? availableServices
        : overrideServices
      : requestedRouteServices;
    const originalContainerList = await this.listComposeServiceContainers(
      input.runtime,
      originalProjectName,
      originalContainerServices,
      {
        includeStopped: copyStoppedServices,
      },
    );
    const originalContainers = originalContainerList.containers;
    const runningOriginalServices = new Set(
      originalContainers
        .filter(isRunningComposeServiceContainer)
        .map((container) => container.serviceName),
    );
    const activeHiddenServices =
      createsHiddenProject
        ? mode === "copy" && copyStoppedServices
          ? requestedRouteServices.filter((service) => runningOriginalServices.has(service))
          : uniqueStrings([
              ...requestedRouteServices,
              ...overrideServices.filter((service) => runningOriginalServices.has(service)),
            ])
        : requestedRouteServices;
    const lifecycleServices =
      createsHiddenProject && copyStoppedServices
        ? availableServices
        : activeHiddenServices;
    const routeServices =
      mode === "copy" && copyStoppedServices
        ? requestedRouteServices.filter((service) => runningOriginalServices.has(service))
        : requestedRouteServices;
    const selectedPorts = input.ports.filter((port) => routeServices.includes(port.serviceName));
    const ports = createsHiddenProject
      ? mergeComposePublishedPorts([
          ...selectedPorts,
          ...buildSupplementalInternalServicePorts(
            activeHiddenServices,
            selectedPorts,
            originalContainers,
            originalContainerList.inspectedRows,
          ),
        ])
      : selectedPorts;
    const disabledOverrideServices =
      mode === "clone" && !copyStoppedServices
        ? overrideServices.filter((service) => !activeHiddenServices.includes(service))
        : [];
    const originalServiceMounts = remapComposeBindMounts(
      await this.resolveOriginalServiceMounts(
        originalContext,
        originalContainers,
        originalContainerList.inspectedRows,
        lifecycleServices,
        {
          sourceClonedVolumes: input.sourceClonedVolumes,
        },
      ),
      input.workspacePathMapping,
    );
    const statefulCloneServices = findStatefulCloneServices(lifecycleServices, ports, originalServiceMounts);
    if (createsHiddenProject && statefulCloneServices.length > 0 && input.allowStatefulClone !== true) {
      throw new Error(
        `Clone attach includes stateful service${statefulCloneServices.length === 1 ? "" : "s"} with persistent mounts: ${statefulCloneServices.join(", ")}. Confirm stateful clone explicitly or use Attach as-is.`,
      );
    }
    const statefulServiceNames = new Set(statefulCloneServices);
    const runtimeReservations =
      createsHiddenProject
        ? await this.readRuntimeNameReservations(input.runtime)
        : emptyRuntimeNameReservations();
    if (
      requestedAttachedProjectName !== undefined &&
      (await this.generatedAttachedProjectNameCollides(
        requestedAttachedProjectName,
        originalProjectName,
        runtimeReservations.composeProjectNames,
      ))
    ) {
      throw new Error(`Compose project name "${requestedAttachedProjectName}" is already in use by ${input.runtime}.`);
    }
    const attachedProjectName =
      !createsHiddenProject
        ? originalProjectName
        : requestedAttachedProjectName ??
          (await this.resolveGeneratedAttachedProjectName(
            buildAttachedProjectName(input.networkName, attachedProjectSourceName, input.networkId),
            originalProjectName,
            runtimeReservations.composeProjectNames,
          ));
    const volumeClonePlan =
      createsHiddenProject
        ? await buildVolumeClonePlan(
            attachedProjectName,
            randomUUID().slice(0, 8),
            originalServiceMounts,
            statefulServiceNames,
            input.workspacePathMapping,
          )
        : { serviceMounts: originalServiceMounts, volumeClones: [], volumeMappings: [] };
    const occupiedContainerNames =
      createsHiddenProject
        ? await this.findOccupiedCloneContainerNames(input.runtime, originalContainers, serviceContainerNameSot, runtimeReservations)
        : new Set<string>();
    const cloneContainerNames =
      createsHiddenProject
        ? buildCloneContainerNames(
            originalProjectName,
            attachedProjectName,
            originalContainers,
            serviceContainerNameSot,
            occupiedContainerNames,
          )
        : new Map<string, string>();
    const overrideFile = await this.writeHiddenPortsOverride(
      attachedProjectName,
      overrideServices,
      ports,
      volumeClonePlan.serviceMounts,
      {
        resetContainerName: createsHiddenProject,
        cloneContainerNames,
        isolatedNetwork: createsHiddenProject ? "pm_isolated" : undefined,
        disabledServices: disabledOverrideServices,
        hostAddress: input.hiddenHostAddress,
        preservePublishedHostPorts: input.preservePublishedHostPorts === true,
      },
    );
    const hiddenContext: ComposeCommandContext = {
      runtime: input.runtime,
      projectName: attachedProjectName,
      workingDirectory: input.workingDirectory,
      composeFiles: appendUniqueComposeFile(composeFiles, overrideFile),
    };
    this.logComposeMutationPlan({
      mode,
      runtime: input.runtime,
      originalProjectName,
      attachedProjectName,
      workingDirectory: input.workingDirectory,
      composeFiles,
      overrideFile,
      requestedServices,
      availableServices,
      routeServices,
      activeHiddenServices,
      lifecycleServices,
      disabledOverrideServices,
      ports,
      originalContainers,
      volumeClones: volumeClonePlan.volumeClones,
      volumeMappings: volumeClonePlan.volumeMappings,
    });
    let originalStopped = false;
    let hiddenStarted = false;
    let hiddenProjectTouched = false;
    let hiddenCreated = false;
    let clonedVolumesCreated = false;

    try {
      if (createsHiddenProject && input.preservePublishedHostPorts === true) {
        await this.assertHiddenPublishPortsAvailable(
          input.runtime,
          {
            attachedProjectName,
            hiddenHostAddress: input.hiddenHostAddress,
            originalProjectName,
            ignoredOriginalServices: new Set(routeServices),
          },
          ports,
        );
      }
      if (mode === "clone" && routeServices.length > 0) {
        await this.runCompose(originalContext, ["stop", ...routeServices]);
        originalStopped = true;
      }
      if (createsHiddenProject) {
        // Mark before copying: a copy that fails midway has already created
        // some clone volumes. Their names carry this run's id, so rollback can
        // remove every planned name without touching another attachment.
        clonedVolumesCreated = volumeClonePlan.volumeClones.length > 0;
        await this.copyVolumes(input.runtime, volumeClonePlan.volumeClones);
      }
      if (activeHiddenServices.length > 0) {
        hiddenProjectTouched = createsHiddenProject;
        await this.runCompose(hiddenContext, ["up", "-d", "--force-recreate", "--no-deps", ...activeHiddenServices]);
        hiddenStarted = true;
      }
      const stoppedCopyServices = copyStoppedServices
        ? lifecycleServices.filter((service) => !activeHiddenServices.includes(service))
        : [];
      if (stoppedCopyServices.length > 0) {
        await this.runCompose(hiddenContext, ["create", "--no-recreate", ...stoppedCopyServices]);
        hiddenCreated = true;
      }
      const hiddenPorts = await this.resolveHiddenPortsAfterComposeUp(input.runtime, attachedProjectName, ports, {
        includeStoppedFallback: copyStoppedServices,
      });
      assertHiddenPortsAreIsolated(hiddenPorts, ports);
      const hiddenContainerList =
        createsHiddenProject
          ? await this.listComposeServiceContainers(input.runtime, attachedProjectName, lifecycleServices, {
              includeStopped: copyStoppedServices,
            })
          : { containers: [], inspectedRows: [] };
      const containerMappings =
        createsHiddenProject
          ? mergeComposeContainerMappingLineage(
              input.sourceContainerMappings ?? [],
              buildContainerCloneMappings(originalContainers, hiddenContainerList.containers),
            )
          : [];
      const clonedVolumes = buildVolumeMutationMappings(volumeClonePlan.volumeMappings);

      return {
        ports: hiddenPorts,
        state: {
          mode,
          runtime: input.runtime,
          originalProjectName,
          attachedProjectName,
          ...(input.workingDirectory !== undefined ? { workingDirectory: input.workingDirectory } : {}),
          composeFiles,
          services: lifecycleServices,
          overrideFile,
          originalPorts: ports.map((port) => ({ ...port })),
          hiddenPorts,
          ...(containerMappings.length > 0 ? { containerMappings } : {}),
          clonedVolumeNames: volumeClonePlan.volumeClones.map((volume) => volume.targetVolumeName),
          ...(clonedVolumes.length > 0 ? { clonedVolumes } : {}),
        },
      };
    } catch (error) {
      await this.logComposeMutationFailureDiagnostics(hiddenContext, activeHiddenServices, overrideFile, error);
      if ((hiddenProjectTouched || hiddenStarted || hiddenCreated) && createsHiddenProject) {
        await this.runCompose(hiddenContext, ["down", "--remove-orphans"]).catch(() => undefined);
      }
      if (hiddenStarted && mode === "in-place") {
        await this.runCompose(originalContext, ["up", "-d", "--force-recreate", "--no-deps", ...routeServices]).catch(() => undefined);
      }
      if (originalStopped) {
        await this.runCompose(originalContext, ["up", "-d", ...routeServices]).catch(() => undefined);
      }
      if (clonedVolumesCreated) {
        await this.removeVolumes(input.runtime, volumeClonePlan.volumeClones.map((volume) => volume.targetVolumeName));
      }
      await fs.rm(overrideFile, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Stops the hidden clone before restoring the original project.
   *
   * Hidden clones can intentionally reuse the original volumes. They must not
   * run concurrently with the restored project, especially for database data
   * directories. If the original cannot start, the hidden clone is restarted so
   * the attachment remains testable and removable.
   */
  async restorePublishedPorts(state: ComposePortMutationState): Promise<void> {
    const originalContext: ComposeCommandContext = {
      runtime: state.runtime,
      projectName: state.originalProjectName,
      workingDirectory: state.workingDirectory,
      composeFiles: state.composeFiles,
    };
    const hiddenContext: ComposeCommandContext = {
      runtime: state.runtime,
      projectName: state.attachedProjectName,
      workingDirectory: state.workingDirectory,
      composeFiles: [...state.composeFiles, state.overrideFile],
    };
    let hiddenStopped = false;

    if (state.mode === "in-place") {
      try {
        await this.runCompose(originalContext, ["up", "-d", "--force-recreate", "--no-deps", ...state.services]);
        await fs.rm(state.overrideFile, { force: true }).catch(() => undefined);
      } catch (error) {
        await this.runCompose(hiddenContext, ["up", "-d", "--force-recreate", "--no-deps", ...state.services]).catch(
          () => undefined,
        );
        throw error;
      }
      return;
    }

    if (state.mode === "copy") {
      try {
        await this.runCompose(hiddenContext, ["stop", ...state.services]);
        hiddenStopped = true;
        await this.runCompose(hiddenContext, ["down", "--remove-orphans"]);
        await fs.rm(state.overrideFile, { force: true }).catch(() => undefined);
      } catch (error) {
        if (hiddenStopped) {
          await this.runCompose(hiddenContext, ["start", ...state.services]).catch(() => undefined);
        }
        throw error;
      }
      return;
    }

    try {
      await this.runCompose(hiddenContext, ["stop", ...state.services]);
      hiddenStopped = true;
      await this.runCompose(originalContext, ["up", "-d", ...state.services]);
      await this.runCompose(hiddenContext, ["down", "--remove-orphans"]);
      // Clone volumes are intentionally preserved on detach because they may
      // contain divergent database state created while the clone was attached.
      await fs.rm(state.overrideFile, { force: true }).catch(() => undefined);
    } catch (error) {
      if (hiddenStopped) {
        await this.runCompose(hiddenContext, ["start", ...state.services]).catch(() => undefined);
      }
      throw error;
    }
  }

  /**
   * Recreates the generated override for a persisted mutation when VS Code's
   * globalStorage was cleaned while the hidden compose project kept running.
   *
   * The persisted mutation is the source of truth for the attached project name,
   * selected services, cloned volumes, and container-name lineage. Static compose
   * service discovery is repeated so no-port services with global container_name
   * values are still disabled in the restored override.
   *
   * Services deleted from the compose files since attach are left out, because
   * Compose rejects an override that defines a service without image or build.
   * Callers that persist state should prune it with `pruneRemovedComposeServices`
   * first; this method only keeps the written YAML valid.
  */
  async restoreHiddenPortsOverride(
    persistedState: ComposePortMutationState,
    options: ComposeHiddenPortsRestoreOptions = {},
  ): Promise<string> {
    const overrideFile =
      options.recoverToStorageDirectory === true
        ? this.getHiddenPortsOverridePath(persistedState.attachedProjectName)
        : persistedState.overrideFile;
    if (options.force !== true && (await fileIsReadable(overrideFile))) {
      return overrideFile;
    }
    const sourceComposeFiles = this.removeGeneratedOverrideFiles(persistedState.composeFiles);

    const sourceContext: ComposeCommandContext = {
      runtime: persistedState.runtime,
      projectName: persistedState.originalProjectName,
      workingDirectory: persistedState.workingDirectory,
      composeFiles: sourceComposeFiles,
    };
    const createsHiddenProject = persistedState.mode === "clone" || persistedState.mode === "copy";
    let definedServices: readonly string[];
    try {
      definedServices = await this.listDefinedComposeServices(sourceContext);
    } catch (error) {
      if (createsHiddenProject) {
        throw new Error(
          `Cannot recreate generated Compose override for ${persistedState.attachedProjectName}: failed to list Compose services. ${formatUnknownError(error)}`,
        );
      }
      definedServices = [];
    }
    const declaredServices = await readComposeDeclaredServiceNames(sourceComposeFiles);
    const state =
      declaredServices === undefined
        ? persistedState
        : pruneComposeMutationServices(persistedState, new Set([...declaredServices, ...definedServices])).mutation;
    const serviceContainerNameSot = createsHiddenProject
      ? await readComposeServiceContainerNames(sourceComposeFiles)
      : new Map<string, string>();
    const configuredContainerNameServices = createsHiddenProject
      ? [...serviceContainerNameSot.keys()]
      : [];
    const overrideServices = buildRestoredOverrideServices(
      state,
      uniqueStrings([...definedServices, ...configuredContainerNameServices]),
    );
    const disabledServices = buildRestoredDisabledOverrideServices(state, overrideServices);
    const restoredCloneContainerNames = createsHiddenProject
      ? await this.resolveRestoredCloneContainerNames(state, serviceContainerNameSot)
      : undefined;
    const restoredServiceMounts = await this.resolveRestoredServiceMounts(state, createsHiddenProject);

    await this.writeHiddenPortsOverride(
      state.attachedProjectName,
      overrideServices,
      state.originalPorts,
      restoredServiceMounts,
      {
        resetContainerName: createsHiddenProject,
        cloneContainerNames: restoredCloneContainerNames,
        isolatedNetwork: createsHiddenProject ? "pm_isolated" : undefined,
        disabledServices,
        overrideFile,
        hostAddress: composeHiddenPublishHostFromState(state),
        preservePublishedHostPorts:
          options.preservePublishedHostPorts ?? composeHiddenPublishPreservesPortsFromState(state),
      },
    );

    return overrideFile;
  }

  /**
   * Removes services that were deleted from the compose files since attach.
   *
   * Runs on every refresh tick, so the common case only reads the compose files.
   * `compose config --services` is asked only when a persisted service is missing
   * from the raw `services:` keys; a service still reported by Compose (for
   * example one created by a merge the line scanner cannot see) is kept. Any read
   * or Compose failure keeps the persisted state unchanged.
   */
  async pruneRemovedComposeServices(state: ComposePortMutationState): Promise<ComposeServicePruneResult> {
    const unchanged: ComposeServicePruneResult = { mutation: state, removedServices: [] };
    const sourceComposeFiles = this.removeGeneratedOverrideFiles(state.composeFiles);
    const declaredServices = await readComposeDeclaredServiceNames(sourceComposeFiles);
    if (declaredServices === undefined || findRemovedComposeServices(state, declaredServices).length === 0) {
      return unchanged;
    }

    let definedServices: readonly string[];
    try {
      definedServices = await this.listDefinedComposeServices({
        runtime: state.runtime,
        projectName: state.originalProjectName,
        workingDirectory: state.workingDirectory,
        composeFiles: sourceComposeFiles,
      });
    } catch {
      return unchanged;
    }

    return pruneComposeMutationServices(state, new Set([...declaredServices, ...definedServices]));
  }

  /**
   * Recovers the exact mount set for a regenerated override.
   *
   * Persisted clone-volume mappings protect the known stateful copies, but they
   * do not describe passthrough bind/tmpfs mounts. Live containers are the best
   * source after globalStorage cleanup; durable clone mappings still win for a
   * container target so a previous partial recovery cannot drift back to the
   * original project volume.
   */
  private async resolveRestoredServiceMounts(
    state: ComposePortMutationState,
    createsHiddenProject: boolean,
  ): Promise<ReadonlyMap<string, readonly ComposeServiceMount[]>> {
    const persistedCloneMounts = buildServiceMountsFromPersistedCloneVolumes(state.clonedVolumes);
    const liveProjectName = createsHiddenProject ? state.attachedProjectName : state.originalProjectName;
    const liveMounts = await this.inspectRestoredServiceMounts(state, liveProjectName).catch(() => undefined);

    return mergeRestoredServiceMounts(liveMounts, persistedCloneMounts);
  }

  /**
   * Reads mounts from the project that is currently carrying the attached
   * traffic. Missing containers are treated as an empty runtime view so restore
   * can still fall back to compose-file mounts or persisted clone-volume state.
   */
  private async inspectRestoredServiceMounts(
    state: ComposePortMutationState,
    projectName: string,
  ): Promise<ReadonlyMap<string, readonly ComposeServiceMount[]>> {
    const containerList = await this.listComposeServiceContainers(state.runtime, projectName, state.services, {
      includeStopped: true,
    });
    if (containerList.containers.length === 0) {
      return new Map();
    }

    return this.inspectServiceMounts(state.runtime, containerList.containers, containerList.inspectedRows);
  }

  /**
   * Rebuilds clone container-name overrides from the live runtime first.
   *
   * globalStorage cleanup can remove the generated override while Docker still
   * has the hidden compose project. In that case the live container name is the
   * current SOT. If only persisted mappings remain, the name is checked against
   * Docker's global reservation table before it is written back into Compose.
   */
  private async resolveRestoredCloneContainerNames(
    state: ComposePortMutationState,
    serviceContainerNameSot: ReadonlyMap<string, string>,
  ): Promise<ReadonlyMap<string, string>> {
    const preferredNames = buildCloneContainerNameMapFromMutation(state);
    const liveContainers = await this.listComposeServiceContainers(state.runtime, state.attachedProjectName, state.services, {
      includeStopped: true,
    }).catch((): ComposeServiceContainerList => ({ containers: [], inspectedRows: [] }));
    let reservations: RuntimeNameReservations;
    try {
      reservations = await this.readRuntimeNameReservations(state.runtime);
    } catch (error) {
      if (restoreNeedsRuntimeNameReservations(state, preferredNames, liveContainers.containers)) {
        throw new Error(
          `Cannot recreate generated Compose override for ${state.attachedProjectName}: failed to verify runtime container name reservations. ${formatUnknownError(error)}`,
        );
      }
      reservations = emptyRuntimeNameReservations();
    }

    return buildRestoredCloneContainerNames(
      state,
      serviceContainerNameSot,
      preferredNames,
      liveContainers.containers,
      reservations,
    );
  }

  /**
   * Recreates an existing hidden clone under a new Compose project name.
   *
   * Compose project names are runtime identity, not a mutable label, so rename
   * is implemented as stop-old, start-new, refresh route state, then best-effort
   * cleanup of the previous hidden project. Volume mounts are inspected from
   * the running clone so stateful cloned volumes are reused rather than copied
   * again.
   */
  async renameAttachedProject(
    state: ComposePortMutationState,
    nextAttachedProjectName: string,
  ): Promise<ComposePublishMutationResult> {
    if (state.mode !== "clone") {
      throw new Error("Only cloned Compose attachments can change the hidden project name.");
    }

    const attachedProjectName = requireComposeProjectName(nextAttachedProjectName);
    if (attachedProjectName === state.attachedProjectName) {
      return {
        ports: state.hiddenPorts,
        state,
      };
    }

    const currentHiddenContext: ComposeCommandContext = {
      runtime: state.runtime,
      projectName: state.attachedProjectName,
      workingDirectory: state.workingDirectory,
      composeFiles: appendUniqueComposeFile([...state.composeFiles], state.overrideFile),
    };
    const sourceContext: ComposeCommandContext = {
      runtime: state.runtime,
      projectName: state.originalProjectName,
      workingDirectory: state.workingDirectory,
      composeFiles: state.composeFiles,
    };
    const currentContainerList = await this.listComposeServiceContainers(
      state.runtime,
      state.attachedProjectName,
      state.services,
    );
    const currentServiceMounts = await this.inspectServiceMounts(
      state.runtime,
      currentContainerList.containers,
      currentContainerList.inspectedRows,
    );
    const serviceContainerNameSot = await readComposeServiceContainerNames(state.composeFiles);
    const originalContainerSources = buildRenameContainerNameSources(state, currentContainerList.containers);
    const definedServices = await this.listDefinedComposeServices(sourceContext);
    const overrideServices = uniqueStrings([
      ...(definedServices.length > 0 ? definedServices : state.services),
      ...serviceContainerNameSot.keys(),
    ]);
    const disabledOverrideServices = overrideServices.filter((service) => !state.services.includes(service));
    const runtimeReservations = await this.readRuntimeNameReservations(state.runtime);
    if (await this.generatedAttachedProjectNameCollides(attachedProjectName, state.originalProjectName, runtimeReservations.composeProjectNames)) {
      throw new Error(`Compose project name "${attachedProjectName}" is already in use by ${state.runtime}.`);
    }
    const occupiedContainerNames = await this.findOccupiedCloneContainerNames(
      state.runtime,
      originalContainerSources,
      serviceContainerNameSot,
      runtimeReservations,
    );
    const cloneContainerNames = buildCloneContainerNames(
      state.originalProjectName,
      attachedProjectName,
      originalContainerSources,
      serviceContainerNameSot,
      occupiedContainerNames,
    );
    const overrideFile = await this.writeHiddenPortsOverride(
      attachedProjectName,
      overrideServices,
      state.originalPorts,
      currentServiceMounts,
      {
        resetContainerName: true,
        cloneContainerNames,
        isolatedNetwork: "pm_isolated",
        disabledServices: disabledOverrideServices,
        hostAddress: composeHiddenPublishHostFromState(state),
        preservePublishedHostPorts: composeHiddenPublishPreservesPortsFromState(state),
      },
    );
    const nextHiddenContext: ComposeCommandContext = {
      runtime: state.runtime,
      projectName: attachedProjectName,
      workingDirectory: state.workingDirectory,
      composeFiles: appendUniqueComposeFile([...state.composeFiles], overrideFile),
    };
    let currentStopped = false;
    let nextStarted = false;

    try {
      await this.runCompose(currentHiddenContext, ["stop", ...state.services]);
      currentStopped = true;
      await this.runCompose(nextHiddenContext, ["up", "-d", "--force-recreate", "--no-deps", ...state.services]);
      nextStarted = true;
      const hiddenPorts = await this.resolveHiddenPortsAfterComposeUp(state.runtime, attachedProjectName, state.originalPorts, {
        includeStoppedFallback: true,
      });
      assertHiddenPortsAreIsolated(hiddenPorts, state.originalPorts);
      const hiddenContainerList = await this.listComposeServiceContainers(state.runtime, attachedProjectName, state.services, {
        includeStopped: true,
      });
      const containerMappings = buildContainerCloneMappings(originalContainerSources, hiddenContainerList.containers);

      await this.runCompose(currentHiddenContext, ["down", "--remove-orphans"]).catch(() => undefined);
      await fs.rm(state.overrideFile, { force: true }).catch(() => undefined);

      return {
        ports: hiddenPorts,
        state: buildRenamedMutationState(state, attachedProjectName, overrideFile, hiddenPorts, containerMappings),
      };
    } catch (error) {
      if (nextStarted) {
        await this.runCompose(nextHiddenContext, ["down", "--remove-orphans"]).catch(() => undefined);
      }
      if (currentStopped) {
        await this.runCompose(currentHiddenContext, ["start", ...state.services]).catch(() => undefined);
      }
      await fs.rm(overrideFile, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Resolves default compose files when labels do not include config_files. */
  private async resolveComposeFiles(
    workingDirectory: string | undefined,
    composeFiles: readonly string[],
  ): Promise<readonly string[]> {
    const explicitFiles = composeFiles.map((file) => file.trim()).filter((file) => file.length > 0);
    if (explicitFiles.length > 0) {
      return uniqueStrings(explicitFiles);
    }

    if (workingDirectory === undefined) {
      throw new Error("Compose attach needs compose file labels or a working directory.");
    }

    const discoveredFiles: string[] = [];
    for (const fileName of DEFAULT_COMPOSE_FILES) {
      const filePath = path.join(workingDirectory, fileName);
      if (await fileExists(filePath)) {
        discoveredFiles.push(filePath);
      }
    }

    if (discoveredFiles.length === 0) {
      throw new Error(`No compose file was found in ${workingDirectory}.`);
    }

    return discoveredFiles;
  }

  /**
   * Docker labels on a previously attached clone can include Port Manager's
   * generated override. Treat it as runtime state, not as a source compose file,
   * so a later mutation cannot stack the same `-f` file onto itself.
   */
  private removeGeneratedOverrideFiles(composeFiles: readonly string[]): readonly string[] {
    const storageDirectory = normalizeComparablePath(this.storageDirectory);

    return composeFiles.filter((file) => {
      const normalizedFile = normalizeComparablePath(file);
      return !isGeneratedOverridePath(normalizedFile, storageDirectory);
    });
  }

  /**
   * Chooses the destination clone's source name without changing the source project.
   *
   * Docker's current project name identifies the runtime source to stop/copy
   * from. The clone name instead follows Compose's own source of truth: top-level
   * `name:` in the original files, then the project directory fallback. That
   * keeps repeated copies stable even when the selected runtime project is
   * already a generated Port Manager clone or was started with an overridden
   * project name.
   */
  private async resolveAttachedProjectSourceName(
    requestedProjectName: string,
    workingDirectory: string | undefined,
    composeFiles: readonly string[],
  ): Promise<string> {
    return (await this.resolveComposeProjectNameFromFiles(workingDirectory, composeFiles)) ?? requestedProjectName;
  }

  /** Reads Compose's file-defined project name, falling back to its default project directory name. */
  private async resolveComposeProjectNameFromFiles(
    workingDirectory: string | undefined,
    composeFiles: readonly string[],
  ): Promise<string | undefined> {
    for (const composeFile of [...composeFiles].reverse()) {
      const configuredName = await readComposeConfiguredProjectName(composeFile);
      if (configuredName !== undefined) {
        return configuredName;
      }
    }

    const projectDirectory = workingDirectory?.trim() || path.dirname(composeFiles[0] ?? "");
    const projectName = path.basename(path.resolve(projectDirectory)).trim();
    return projectName.length === 0 ? undefined : projectName;
  }

  /**
   * Keeps generated clone names stable until they would overwrite an existing
   * generated override or target the source project itself. Same-network copies
   * can share the same deterministic base name, so collisions receive a short
   * per-copy suffix while explicit user-supplied project names remain exact.
   */
  private async resolveGeneratedAttachedProjectName(
    baseName: string,
    originalProjectName: string,
    runtimeComposeProjectNames: ReadonlySet<string>,
  ): Promise<string> {
    if (!(await this.generatedAttachedProjectNameCollides(baseName, originalProjectName, runtimeComposeProjectNames))) {
      return baseName;
    }

    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = buildAttachedProjectCollisionName(baseName, randomUUID().replace(/-/g, "").slice(0, 8));
      if (!(await this.generatedAttachedProjectNameCollides(candidate, originalProjectName, runtimeComposeProjectNames))) {
        return candidate;
      }
    }

    return buildAttachedProjectCollisionName(baseName, randomUUID().replace(/-/g, "").slice(0, 12));
  }

  private async generatedAttachedProjectNameCollides(
    projectName: string,
    originalProjectName: string,
    runtimeComposeProjectNames: ReadonlySet<string>,
  ): Promise<boolean> {
    if (projectName === originalProjectName) {
      return true;
    }

    if (runtimeComposeProjectNames.has(projectName)) {
      return true;
    }

    return fileExists(this.getHiddenPortsOverridePath(projectName));
  }

  private getHiddenPortsOverridePath(attachedProjectName: string): string {
    return path.join(this.storageDirectory, `${attachedProjectName}.ports.override.yaml`);
  }

  /** Writes a Compose override whose only job is to replace published ports. */
  private async writeHiddenPortsOverride(
    attachedProjectName: string,
    services: readonly string[],
    ports: readonly ComposePublishedPort[],
    serviceMounts: ReadonlyMap<string, readonly ComposeServiceMount[]>,
    options: {
      readonly resetContainerName: boolean;
      readonly cloneContainerNames?: ReadonlyMap<string, string>;
      readonly isolatedNetwork?: string;
      readonly disabledServices?: readonly string[];
      readonly overrideFile?: string;
      readonly hostAddress?: string;
      readonly preservePublishedHostPorts?: boolean;
    },
  ): Promise<string> {
    const overrideFile = options.overrideFile ?? this.getHiddenPortsOverridePath(attachedProjectName);
    await fs.mkdir(path.dirname(overrideFile), { recursive: true });
    const hostAddress = normalizeHiddenPublishHost(options.hostAddress);
    const portsByService = groupPortsByService(ports);
    const disabledServices = new Set(options.disabledServices ?? []);
    const lines = ["services:"];

    for (const serviceName of uniqueStrings(services)) {
      const servicePorts = portsByService.get(serviceName) ?? [];
      const serviceIsDisabled = disabledServices.has(serviceName);
      lines.push(`  ${quoteYamlString(serviceName)}:`);
      if (options.resetContainerName) {
        const cloneContainerName = serviceIsDisabled ? undefined : options.cloneContainerNames?.get(serviceName);
        if (cloneContainerName === undefined) {
          lines.push("    container_name: !reset null");
        } else {
          lines.push(`    container_name: ${quoteYamlString(cloneContainerName)}`);
        }
        lines.push("    network_mode: !reset null");
        lines.push("    links: !reset []");
        lines.push("    external_links: !reset []");
      }
      if (serviceIsDisabled) {
        lines.push("    profiles: !override");
        lines.push("      - 'pm_unattached'");
      }
      if (options.isolatedNetwork !== undefined) {
        lines.push("    networks: !override");
        lines.push(`      - ${quoteYamlString(options.isolatedNetwork)}`);
      }
      if (servicePorts.length === 0) {
        lines.push("    ports: !override []");
      } else {
        lines.push("    labels:");
        lines.push("      newdlops.portmanager.compose-clone-service: '1'");
        for (const port of servicePorts) {
          lines.push(
            `      ${quoteYamlString(buildLogicalPortLabelKey(port.containerPort, port.protocol))}: ${quoteYamlString(String(port.logicalPort))}`,
          );
        }
        lines.push("    ports: !override");
        for (const port of servicePorts) {
          lines.push(
            `      - ${quoteYamlString(formatHiddenPublishedPort(port, hostAddress, options.preservePublishedHostPorts === true))}`,
          );
        }
      }

      const mounts = serviceMounts.get(serviceName) ?? [];
      if (mounts.length > 0) {
        lines.push("    volumes: !override");
        for (const mount of mounts) {
          appendServiceMount(lines, mount);
        }
      }
    }

    const volumeNames = collectVolumeNames(serviceMounts);
    if (volumeNames.size > 0) {
      lines.push("volumes:");
      for (const [sourceKey, volumeName] of volumeNames) {
        lines.push(`  ${quoteYamlString(sourceKey)}:`);
        lines.push("    external: true");
        lines.push(`    name: ${quoteYamlString(volumeName)}`);
      }
    }
    if (options.isolatedNetwork !== undefined) {
      lines.push("networks:");
      lines.push(`  ${quoteYamlString(options.isolatedNetwork)}:`);
      lines.push("    labels:");
      lines.push("      newdlops.portmanager.compose-clone: '1'");
      lines.push(`      newdlops.portmanager.compose-project: ${quoteYamlString(attachedProjectName)}`);
    }

    await fs.writeFile(overrideFile, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    return overrideFile;
  }

  /** Finds the original service containers before mutation; copy mode also needs stopped containers. */
  private async listComposeServiceContainers(
    runtime: "docker" | "podman",
    originalProjectName: string,
    services: readonly string[],
    options: ComposeServiceContainerListOptions = {},
  ): Promise<ComposeServiceContainerList> {
    const serviceSet = new Set(services);
    const { rows, inspectedRows } = await this.listRuntimeRowsWithInspectNames(runtime, {
      includeStopped: options.includeStopped === true,
      composeProjectName: originalProjectName,
      composeServices: services,
    });
    const runningContainerIds =
      options.includeStopped === true
        ? await this.listRunningContainerIds(runtime, {
            composeProjectName: originalProjectName,
            composeServices: services,
          }).catch(() => undefined)
        : undefined;
    const containers = selectCurrentComposeServiceContainers(parseComposeServiceContainerRows(rows, inspectedRows))
      .filter(
        (candidate) =>
          candidate.composeProject === originalProjectName &&
          serviceSet.has(candidate.serviceName),
      )
      .map((container) => ({
        ...container,
        isRunning: runningContainerIds?.has(container.id) ?? container.isRunning,
      }));

    return {
      containers,
      inspectedRows,
    };
  }

  /**
   * Resolves source mounts before generating clone overrides.
   *
   * Runtime inspect is exact for containers that Compose managed to create, but
   * attach also needs services that failed before reaching a running container.
   * The normalized Compose config supplies those declared bind/volume mounts;
   * inspected mounts win for materialized containers, and copied-clone metadata
   * wins last so an existing hidden project's state remains the source.
   */
  private async resolveOriginalServiceMounts(
    context: ComposeCommandContext,
    containers: readonly ComposeServiceContainer[],
    inspectedRows: readonly RuntimeContainerInspectRow[],
    services: readonly string[],
    options: {
      readonly sourceClonedVolumes?: readonly ComposeVolumeMutationMapping[];
    } = {},
  ): Promise<ReadonlyMap<string, readonly ComposeServiceMount[]>> {
    if (containers.length > 0) {
      const inspectedMounts = await this.inspectServiceMounts(context.runtime, containers, inspectedRows);
      const inspectedServices = new Set(containers.map((container) => container.serviceName));
      const hasServiceWithoutContainer = services.some((serviceName) => !inspectedServices.has(serviceName));
      if (!hasServiceWithoutContainer) {
        const sourceCloneMounts = buildServiceMountsFromCopySourceVolumes(options.sourceClonedVolumes, services);
        return mergeRestoredServiceMounts(inspectedMounts, sourceCloneMounts);
      }
      try {
        const configMounts = await this.readComposeConfigServiceMounts(context, services);
        const sourceCloneMounts = buildServiceMountsFromCopySourceVolumes(options.sourceClonedVolumes, services);
        const configAndInspectedMounts = mergeRestoredServiceMounts(configMounts, inspectedMounts);

        return mergeRestoredServiceMounts(configAndInspectedMounts, sourceCloneMounts);
      } catch {
        const sourceCloneMounts = buildServiceMountsFromCopySourceVolumes(options.sourceClonedVolumes, services);
        return mergeRestoredServiceMounts(inspectedMounts, sourceCloneMounts);
      }
    }

    const configMounts = await this.readComposeConfigServiceMounts(context, services);
    const sourceCloneMounts = buildServiceMountsFromCopySourceVolumes(options.sourceClonedVolumes, services);
    return mergeRestoredServiceMounts(configMounts, sourceCloneMounts);
  }

  /** Reads service mount declarations from Docker/Podman's normalized Compose config JSON. */
  private async readComposeConfigServiceMounts(
    context: ComposeCommandContext,
    services: readonly string[],
  ): Promise<ReadonlyMap<string, readonly ComposeServiceMount[]>> {
    const result = await this.runCommand(context.runtime, this.buildComposeArgs(context, ["config", "--format", "json"]), {
      timeoutMs: COMPOSE_TIMEOUT_MS,
      ...(context.workingDirectory !== undefined ? { cwd: context.workingDirectory } : {}),
    });

    return parseComposeConfigServiceMounts(result.stdout, context.projectName, context.workingDirectory, services);
  }

  /** Converts Docker inspect mount rows into exact hidden-project overrides. */
  private async inspectServiceMounts(
    runtime: "docker" | "podman",
    containers: readonly ComposeServiceContainer[],
    inspectedRows: readonly RuntimeContainerInspectRow[] = [],
  ): Promise<ReadonlyMap<string, readonly ComposeServiceMount[]>> {
    if (containers.length === 0) {
      throw new Error("No running compose service containers were found for attach.");
    }

    const inspected =
      inspectedRows.length > 0
        ? inspectedRows
        : parseContainerInspectRows(
            (
              await this.runCommand(runtime, ["container", "inspect", ...containers.map((container) => container.id)], {
                timeoutMs: INSPECT_TIMEOUT_MS,
              })
            ).stdout,
          );
    if (inspected.length === 0) {
      throw new Error("Container inspect did not return mount metadata for compose attach.");
    }

    const grouped = new Map<string, readonly ComposeServiceMount[]>();

    for (const row of inspected) {
      const selectedContainer = findInspectedServiceContainer(row, containers);
      if (selectedContainer === undefined) {
        continue;
      }

      const serviceName = findInspectServiceName(row) ?? selectedContainer.serviceName;
      if (serviceName === undefined) {
        continue;
      }

      const mounts = parseContainerMounts(serviceName, row.Mounts ?? [], selectedContainer.id);
      const existingMounts = grouped.get(serviceName);
      if (existingMounts !== undefined && (existingMounts.length > 0 || mounts.length > 0)) {
        throw new Error(`Scaled compose service ${serviceName} has volume mounts and cannot be safely attached.`);
      }

      grouped.set(serviceName, mounts);
    }

    return grouped;
  }

  /** Lists services from the current compose file set before mutating runtime containers. */
  private async listDefinedComposeServices(
    context: ComposeCommandContext,
  ): Promise<readonly string[]> {
    const result = await this.runCommand(context.runtime, this.buildComposeArgs(context, ["config", "--services"]), {
      timeoutMs: COMPOSE_TIMEOUT_MS,
      ...(context.workingDirectory !== undefined ? { cwd: context.workingDirectory } : {}),
    });
    return uniqueStrings(
      result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    );
  }

  /**
   * Lists services that already have compose containers, including stopped
   * profile services. Copy attach preserves the user's materialized stack, so
   * this runtime view is merged with static config service names.
   */
  private async listExistingComposeServices(
    context: ComposeCommandContext,
  ): Promise<readonly string[]> {
    const result = await this.runCommand(context.runtime, this.buildComposeArgs(context, ["ps", "--all", "--services"]), {
      timeoutMs: COMPOSE_TIMEOUT_MS,
      ...(context.workingDirectory !== undefined ? { cwd: context.workingDirectory } : {}),
    });
    return uniqueStrings(
      result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    );
  }

  /** Reads the runtime's running-only container ids for lifecycle classification. */
  private async listRunningContainerIds(
    runtime: "docker" | "podman",
    options: ComposeServiceContainerListOptions = {},
  ): Promise<ReadonlySet<string>> {
    const rows = await this.listRuntimeRows(runtime, {
      composeProjectName: options.composeProjectName,
      composeServices: options.composeServices,
    });
    return new Set(rows.map(readRuntimeContainerId).filter((id): id is string => id !== undefined));
  }

  /** Drops stale runtime-label services before mutating current compose services. */
  private filterAvailableComposeServices(
    projectName: string,
    services: readonly string[],
    definedServicesList: readonly string[],
  ): readonly string[] {
    const definedServices = new Set(definedServicesList);
    const missingServices = services.filter((service) => !definedServices.has(service));
    const matchedServices = services.filter((service) => definedServices.has(service));

    if (matchedServices.length === 0) {
      throw new Error(
        `Compose file set for project ${projectName} does not define any selected service. Missing service${missingServices.length === 1 ? "" : "s"}: ${missingServices.join(", ")}.`,
      );
    }

    return matchedServices;
  }

  /** Records the composed attach plan so a later Docker failure has domain context. */
  private logComposeMutationPlan(plan: ComposeMutationLogPlan): void {
    if (!devLogEnabled()) {
      return;
    }

    devLog(
      "ts-compose",
      [
        "mutation plan",
        `mode=${plan.mode}`,
        `runtime=${plan.runtime}`,
        `original=${plan.originalProjectName}`,
        `attached=${plan.attachedProjectName}`,
        `cwd=${quoteLogScalar(plan.workingDirectory ?? "-")}`,
        `composeFiles=${formatStringListForLog(plan.composeFiles)}`,
        `override=${quoteLogScalar(plan.overrideFile)}`,
        `requestedServices=${formatStringListForLog(plan.requestedServices)}`,
        `availableServices=${formatStringListForLog(plan.availableServices)}`,
        `routeServices=${formatStringListForLog(plan.routeServices)}`,
        `activeHiddenServices=${formatStringListForLog(plan.activeHiddenServices)}`,
        `lifecycleServices=${formatStringListForLog(plan.lifecycleServices)}`,
        `disabledServices=${formatStringListForLog(plan.disabledOverrideServices)}`,
        `ports=${formatComposePortsForLog(plan.ports)}`,
        `sourceContainers=${formatComposeContainersForLog(plan.originalContainers)}`,
        `volumeClones=${formatVolumeClonesForLog(plan.volumeClones)}`,
        `volumeMappings=${formatVolumeMappingsForLog(plan.volumeMappings)}`,
      ].join(" "),
    );
  }

  /**
   * Captures post-failure runtime state before rollback removes the evidence.
   *
   * These commands are diagnostic only. Every failure is swallowed so cleanup and
   * the original error path remain unchanged when Docker is already unhealthy.
   */
  private async logComposeMutationFailureDiagnostics(
    context: ComposeCommandContext,
    activeHiddenServices: readonly string[],
    overrideFile: string,
    error: unknown,
  ): Promise<void> {
    if (!devLogEnabled()) {
      return;
    }

    devLog(
      "ts-compose",
      `mutation failure project=${context.projectName} services=${formatStringListForLog(activeHiddenServices)} error=${sanitizeLogText(formatUnknownError(error), 16_000)}`,
    );

    const overrideText = await fs.readFile(overrideFile, "utf8").catch(() => undefined);
    if (overrideText !== undefined) {
      devLog(
        "ts-compose",
        `failure override file=${quoteLogScalar(overrideFile)} bytes=${Buffer.byteLength(overrideText, "utf8")} text=${sanitizeLogText(overrideText, 16_000)}`,
      );
    } else {
      devLog("ts-compose", `failure override file=${quoteLogScalar(overrideFile)} unreadable`);
    }

    await this.runDiagnosticComposeCommand(context, ["ps", "--all"], "failure compose ps");
    if (activeHiddenServices.length > 0) {
      await this.runDiagnosticComposeCommand(
        context,
        ["logs", "--no-color", "--tail", "120", ...activeHiddenServices],
        "failure compose logs",
      );
    }
    await this.logRuntimeProjectContainers(context.runtime, context.projectName);
  }

  private async runDiagnosticComposeCommand(
    context: ComposeCommandContext,
    args: readonly string[],
    label: string,
  ): Promise<void> {
    try {
      const result = await this.runCommand(context.runtime, this.buildComposeArgs(context, args), {
        timeoutMs: COMPOSE_TIMEOUT_MS,
        ...(context.workingDirectory !== undefined ? { cwd: context.workingDirectory } : {}),
      });
      devLog("ts-compose", `${label} ${formatCommandResultForLog(result, 16_000)}`);
    } catch (error) {
      devLog("ts-compose", `${label} failed error=${sanitizeLogText(formatUnknownError(error), 16_000)}`);
    }
  }

  private async logRuntimeProjectContainers(runtime: "docker" | "podman", projectName: string): Promise<void> {
    try {
      const listResult = await this.runCommand(
        runtime,
        buildRuntimeContainerListArgs(runtime, {
          includeStopped: true,
          composeProjectName: projectName,
        }),
        { timeoutMs: LIST_TIMEOUT_MS },
      );
      devLog("ts-compose", `failure runtime containers project=${projectName} ${formatCommandResultForLog(listResult, 16_000)}`);

      const containerIds = uniqueStrings(
        listResult.stdout
          .split(/\r?\n/)
          .map((line) => parseRuntimeContainerRow(line.trim()))
          .filter((row): row is RuntimeContainerRow => row !== undefined)
          .map(readRuntimeContainerId)
          .filter((id): id is string => id !== undefined),
      );
      if (containerIds.length === 0) {
        return;
      }

      const inspectResult = await this.runCommand(runtime, ["container", "inspect", ...containerIds], {
        timeoutMs: INSPECT_TIMEOUT_MS,
      });
      devLog("ts-compose", `failure runtime inspect project=${projectName} ${formatCommandResultForLog(inspectResult, 16_000)}`);
    } catch (error) {
      devLog("ts-compose", `failure runtime container diagnostics project=${projectName} failed error=${sanitizeLogText(formatUnknownError(error), 16_000)}`);
    }
  }

  /**
   * Fails before stopping the original project when another running container
   * already owns the exact host publish required by the hidden clone.
   *
   * Source services that this mutation will stop are ignored here: their current
   * wildcard publishes are expected to disappear before the clone starts, while
   * unrelated projects and stale clones must fail fast before any lifecycle work.
   */
  private async assertHiddenPublishPortsAvailable(
    runtime: "docker" | "podman",
    options: {
      readonly attachedProjectName: string;
      readonly hiddenHostAddress: string | undefined;
      readonly originalProjectName: string;
      readonly ignoredOriginalServices: ReadonlySet<string>;
    },
    ports: readonly ComposePublishedPort[],
  ): Promise<void> {
    const hiddenHost = normalizeHiddenPublishHost(options.hiddenHostAddress);
    const rows = await this.listRuntimeRows(runtime);
    const conflicts = findRuntimePublishedPortConflicts(
      rows,
      {
        attachedProjectName: options.attachedProjectName,
        hiddenHostAddress: hiddenHost,
        originalProjectName: options.originalProjectName,
        ignoredOriginalServices: options.ignoredOriginalServices,
      },
      ports,
    );
    if (conflicts.length === 0) {
      return;
    }

    const formatted = conflicts.map(formatRuntimePublishedPortConflict).join(", ");
    throw new Error(
      `Compose hidden project ${options.attachedProjectName} cannot publish logical port${conflicts.length === 1 ? "" : "s"} because another running container already owns the target host port: ${formatted}. Detach or remove the existing compose clone, or attach this project to a different logical network.`,
    );
  }

  /** Copies Docker volumes before the hidden service starts so clone traffic has isolated state. */
  private async copyVolumes(runtime: "docker" | "podman", volumeClones: readonly VolumeClonePlan[]): Promise<void> {
    for (const volume of volumeClones) {
      if (devLogEnabled()) {
        devLog(
          "ts-compose",
          `volume copy start kind=${volume.sourceKind} source=${quoteLogScalar(volume.sourceName)} target=${quoteLogScalar(volume.targetVolumeName)} path=${quoteLogScalar(volume.containerPath)} sourceContainer=${quoteLogScalar(volume.sourceContainerId ?? "-")}`,
        );
      }
      await this.runCommand(runtime, ["volume", "create", volume.targetVolumeName], {
        timeoutMs: LIST_TIMEOUT_MS,
      });
      if (volume.sourceContainerId !== undefined) {
        await this.copyVolumeFromContainerMount(runtime, volume);
        if (devLogEnabled()) {
          devLog("ts-compose", `volume copy ok target=${volume.targetVolumeName}`);
        }
        continue;
      }

      await this.copyVolumeFromRuntimeMount(runtime, volume);
      if (devLogEnabled()) {
        devLog("ts-compose", `volume copy ok target=${volume.targetVolumeName}`);
      }
    }
  }

  /** Copies the mounted data exactly as the source container sees it. */
  private async copyVolumeFromContainerMount(runtime: "docker" | "podman", volume: VolumeClonePlan): Promise<void> {
    const result = await this.runCommand(
      runtime,
      [
        "run",
        "--rm",
        "--volumes-from",
        volume.sourceContainerId!,
        "-v",
        `${volume.targetVolumeName}:/to`,
        VOLUME_COPY_IMAGE,
        "sh",
        "-lc",
        buildVolumeCopyScript(),
        "sh",
        volume.containerPath,
      ],
      { timeoutMs: VOLUME_COPY_TIMEOUT_MS },
    );
    logSkippedVolumeCopyEntries(volume, result);
  }

  /** Fallback for recovered clone metadata when no source container exists anymore. */
  private async copyVolumeFromRuntimeMount(runtime: "docker" | "podman", volume: VolumeClonePlan): Promise<void> {
    const sourceMount = `${volume.sourceName}:/from:ro`;
    const result = await this.runCommand(
      runtime,
      [
        "run",
        "--rm",
        "-v",
        sourceMount,
        "-v",
        `${volume.targetVolumeName}:/to`,
        VOLUME_COPY_IMAGE,
        "sh",
        "-lc",
        buildVolumeCopyScript(),
        "sh",
        "/from",
      ],
      { timeoutMs: VOLUME_COPY_TIMEOUT_MS },
    );
    logSkippedVolumeCopyEntries(volume, result);
  }

  /** Best-effort rollback for cloned volumes created before a failed attach. */
  private async removeVolumes(runtime: "docker" | "podman", volumeNames: readonly string[]): Promise<void> {
    for (const volumeName of volumeNames) {
      await this.runCommand(runtime, ["volume", "rm", "-f", volumeName], {
        timeoutMs: LIST_TIMEOUT_MS,
      }).catch(() => undefined);
    }
  }

  /** Reads Docker's current hidden compose containers after recreate. */
  private async discoverHiddenComposeCandidates(
    runtime: "docker" | "podman",
    attachedProjectName: string,
    options: ComposeServiceContainerListOptions = {},
  ): Promise<readonly ContainerServiceCandidate[]> {
    const { rows } = await this.listRuntimeRowsWithInspectNames(runtime, {
      includeStopped: options.includeStopped === true,
      composeProjectName: attachedProjectName,
    });
    return parseContainerRows(runtime, rows).filter((candidate) => candidate.composeProject === attachedProjectName);
  }

  /**
   * Waits briefly for Docker/Podman to expose the hidden project's published
   * ports after `compose up`. Runtime list output can lag behind compose's
   * return, so attach treats route publication as a convergence step.
   */
  private async resolveHiddenPortsAfterComposeUp(
    runtime: "docker" | "podman",
    attachedProjectName: string,
    ports: readonly ComposePublishedPort[],
    options: HiddenPortResolutionOptions = {},
  ): Promise<readonly ComposePublishedPort[]> {
    let lastCandidates: readonly ContainerServiceCandidate[] = [];
    let lastError: Error | undefined;

    for (let attempt = 0; attempt < HIDDEN_PORT_DISCOVERY_ATTEMPTS; attempt += 1) {
      lastCandidates = await this.discoverHiddenComposeCandidates(runtime, attachedProjectName);
      try {
        return resolveHiddenPorts(attachedProjectName, ports, lastCandidates);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }

      if (attempt + 1 < HIDDEN_PORT_DISCOVERY_ATTEMPTS) {
        await sleep(HIDDEN_PORT_DISCOVERY_DELAY_MS);
      }
    }

    if (options.includeStoppedFallback === true) {
      const stoppedCandidates = await this.discoverHiddenComposeCandidates(runtime, attachedProjectName, {
        includeStopped: true,
      });
      return resolveHiddenPorts(attachedProjectName, ports, stoppedCandidates);
    }

    throw lastError ?? new Error(`Hidden compose project ${attachedProjectName} did not publish selected ports.`);
  }

  /**
   * Finds selected service container names that Docker already reserves.
   *
   * Compose `container_name` is global, not project-scoped. A stopped original
   * container can still block a clone, so explicit SOT names are checked by
   * container name before the hidden override is written.
   */
  private async findOccupiedCloneContainerNames(
    runtime: "docker" | "podman",
    sourceContainers: readonly ComposeServiceContainer[],
    serviceContainerNameSot: ReadonlyMap<string, string>,
    reservations: RuntimeNameReservations,
  ): Promise<ReadonlySet<string>> {
    const occupiedNames = new Set(reservations.containerNames);
    for (const container of sourceContainers) {
      const containerName = normalizeContainerNameText(container.name);
      if (containerName.length > 0) {
        occupiedNames.add(containerName);
      }
    }
    const sourceServices = new Set(sourceContainers.map((container) => container.serviceName));
    const sotNames = uniqueStrings(
      [...serviceContainerNameSot]
        .filter(([serviceName]) => sourceServices.has(serviceName))
        .map(([, containerName]) => normalizeContainerNameText(containerName))
        .filter((name) => name.length > 0),
    );

    for (const containerName of sotNames) {
      if (occupiedNames.has(containerName)) {
        continue;
      }

      try {
        await this.runCommand(runtime, ["container", "inspect", containerName], {
          timeoutMs: INSPECT_TIMEOUT_MS,
        });
        occupiedNames.add(containerName);
      } catch {
        // Missing names are the normal path; the clone can keep the SOT exactly.
      }
    }

    return occupiedNames;
  }

  /**
   * Reads Docker/Podman's global name reservation table.
   *
   * Container names are globally reserved, while Compose project names can
   * remain materialized in Docker/Podman after Port Manager's generated override
   * file was deleted. Both identities must be treated as collisions before a
   * new hidden clone writes its override and starts containers.
   */
  private async readRuntimeNameReservations(runtime: "docker" | "podman"): Promise<RuntimeNameReservations> {
    const result = await this.runCommand(
      runtime,
      ["container", "ps", "--all", "--no-trunc", "--format", "{{json .}}"],
      { timeoutMs: LIST_TIMEOUT_MS },
    );
    const rows = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map(parseRuntimeContainerRow)
      .filter((row): row is RuntimeContainerRow => row !== undefined);

    const containersByName = new Map<string, RuntimeContainerReservation[]>();
    const composeProjectNames = new Set<string>();
    const containerNames = new Set<string>();

    for (const row of rows) {
      const name = readRuntimeContainerName(row);
      const id = readRuntimeContainerId(row);
      const labels = parseRuntimeLabels(row.Labels);
      const composeProjectName = readRuntimeLabel(labels, "com.docker.compose.project", "io.podman.compose.project");
      const composeServiceName = readRuntimeLabel(labels, "com.docker.compose.service", "io.podman.compose.service");

      if (composeProjectName !== undefined) {
        composeProjectNames.add(composeProjectName);
      }
      if (name === undefined || id === undefined) {
        continue;
      }

      containerNames.add(name);
      const reservations = containersByName.get(name) ?? [];
      reservations.push({
        id,
        name,
        ...(composeProjectName !== undefined ? { composeProjectName } : {}),
        ...(composeServiceName !== undefined ? { composeServiceName } : {}),
      });
      containersByName.set(name, reservations);
    }

    return {
      containerNames,
      composeProjectNames,
      containersByName,
    };
  }

  /**
   * Reads runtime list rows and repairs container names from inspect.
   *
   * Docker/Podman summary rows are optimized for display and can omit names in
   * edge cases. Attach state needs the exact runtime name because later Docker
   * lifecycle commands are rewritten to that stable target instead of a stale id.
   */
  private async listRuntimeRowsWithInspectNames(
    runtime: "docker" | "podman",
    options: ComposeServiceContainerListOptions = {},
  ): Promise<{
    readonly rows: readonly RuntimeContainerRow[];
    readonly inspectedRows: readonly RuntimeContainerInspectRow[];
  }> {
    const rows = await this.listRuntimeRows(runtime, options);
    const containerIds = uniqueStrings(rows.map((row) => readRuntimeContainerId(row)).filter((id): id is string => id !== undefined));
    if (containerIds.length === 0) {
      return { rows, inspectedRows: [] };
    }

    try {
      const inspectResult = await this.runCommand(runtime, ["container", "inspect", ...containerIds], {
        timeoutMs: INSPECT_TIMEOUT_MS,
      });
      const inspectedRows = parseContainerInspectRows(inspectResult.stdout);
      return {
        rows: mergeRuntimeContainerRowsWithInspectNames(rows, inspectedRows),
        inspectedRows,
      };
    } catch {
      return { rows, inspectedRows: [] };
    }
  }

  /**
   * Reads Docker/Podman container summary rows without inspect repair.
   *
   * Compose attach can run while many unrelated containers exist on Docker
   * Desktop. Project filters are pushed into the runtime command so expensive
   * inspect repair only touches containers that can influence this mutation.
   */
  private async listRuntimeRows(
    runtime: "docker" | "podman",
    options: ComposeServiceContainerListOptions = {},
  ): Promise<readonly RuntimeContainerRow[]> {
    const result = await this.runCommand(
      runtime,
      buildRuntimeContainerListArgs(runtime, options),
      {
        timeoutMs: LIST_TIMEOUT_MS,
      },
    );
    const rows = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map(parseRuntimeContainerRow)
      .filter((row): row is RuntimeContainerRow => row !== undefined);

    return filterRuntimeRowsForComposeServices(rows, options.composeServices);
  }

  /** Runs `docker compose` or `podman compose` with persisted cwd/file context. */
  private async runCompose(context: ComposeCommandContext, args: readonly string[]): Promise<void> {
    await this.runCommand(context.runtime, this.buildComposeArgs(context, args), {
      timeoutMs: COMPOSE_TIMEOUT_MS,
      ...(context.workingDirectory !== undefined ? { cwd: context.workingDirectory } : {}),
    });
  }

  private buildComposeArgs(context: ComposeCommandContext, args: readonly string[]): readonly string[] {
    return [
      "compose",
      "-p",
      context.projectName,
      ...context.composeFiles.flatMap((file) => ["-f", file]),
      ...args,
    ];
  }

}

/**
 * Shell body shared by both volume copy paths. `$1` is the source path inside
 * the copy container and the clone volume is mounted at `/to`.
 *
 * BusyBox `cp -a` copies every readable entry but still exits non-zero when one
 * directory entry cannot be read. Docker Desktop file sharing lists host Unix
 * sockets (for example Git's `.git/fsmonitor--daemon.ipc`) yet answers ENOENT
 * or EOPNOTSUPP to `lstat`, and a live bind mount can lose files while the copy
 * runs. An entry that the source still cannot resolve on a second look cannot
 * belong to a point-in-time copy, so the script reports it on stdout and
 * succeeds. Every other `cp` error, including a "can't stat" entry that
 * resolves on the second look, still fails the attach with the original stderr.
 */
export function buildVolumeCopyScript(): string {
  const statErrorPrefix = "cp: can't stat '";
  // musl strerror text for ENOENT and EOPNOTSUPP in the pinned copy image.
  const unresolvedEntrySuffixes = ["': No such file or directory", "': Not supported"];

  return [
    "set -eu",
    "src=$1",
    "if [ -f \"$src\" ]; then",
    "  cp -a \"$src\" /to/",
    "  exit 0",
    "fi",
    "[ -d \"$src\" ] || exit 0",
    "cd \"$src\"",
    "errors=$(mktemp)",
    "if cp -a . /to 2>\"$errors\"; then",
    "  exit 0",
    "fi",
    "fatal=0",
    "while IFS= read -r line; do",
    "  entry=",
    "  case $line in",
    ...unresolvedEntrySuffixes.flatMap((suffix) => [
      `    "${statErrorPrefix}"*"${suffix}")`,
      `      entry=\${line%"${suffix}"}`,
      "      ;;",
    ]),
    "  esac",
    `  entry=\${entry#"${statErrorPrefix}"}`,
    "  if [ -z \"$entry\" ] || [ -e \"$entry\" ] || [ -L \"$entry\" ]; then",
    "    fatal=1",
    "  else",
    `    printf '%s%s\\n' '${VOLUME_COPY_SKIPPED_PREFIX}' "$entry"`,
    "  fi",
    "done < \"$errors\"",
    "if [ \"$fatal\" -ne 0 ] || [ ! -s \"$errors\" ]; then",
    "  cat \"$errors\" >&2",
    "  exit 1",
    "fi",
  ].join("\n");
}

/** Reads the source entries that the volume copy script reported as skipped. */
export function parseSkippedVolumeCopyEntries(stdout: string): readonly string[] {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith(VOLUME_COPY_SKIPPED_PREFIX))
    .map((line) => line.slice(VOLUME_COPY_SKIPPED_PREFIX.length));
}

/** Records skipped copy entries so a partial clone can be traced from the dev-log. */
function logSkippedVolumeCopyEntries(volume: VolumeClonePlan, result: ContainerCommandResult): void {
  if (!devLogEnabled()) {
    return;
  }

  const skippedEntries = parseSkippedVolumeCopyEntries(result.stdout);
  if (skippedEntries.length === 0) {
    return;
  }

  devLog(
    "ts-compose",
    `volume copy skipped unreadable entries target=${volume.targetVolumeName} count=${skippedEntries.length} entries=${sanitizeLogText(formatStringListForLog(skippedEntries))}`,
  );
}

function formatCommandOptionsForLog(options: { readonly timeoutMs?: number; readonly cwd?: string }): string {
  return `cwd=${quoteLogScalar(options.cwd ?? "-")} timeoutMs=${options.timeoutMs ?? "-"}`;
}

function formatCommandForLog(executable: string, args: readonly string[]): string {
  return sanitizeLogText([executable, ...args].map(quoteCommandPartForLog).join(" "), 8_000);
}

function quoteCommandPartForLog(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }

  return JSON.stringify(value);
}

function formatCommandResultForLog(result: ContainerCommandResult, previewLimit = 8_000): string {
  return [
    formatCommandResultSummaryForLog(result),
    `stdout=${JSON.stringify(sanitizeLogText(result.stdout, previewLimit))}`,
    `stderr=${JSON.stringify(sanitizeLogText(result.stderr, previewLimit))}`,
  ].join(" ");
}

/** Success rows stay compact; full command output is retained for failure diagnostics. */
function formatCommandResultSummaryForLog(result: ContainerCommandResult): string {
  return [
    `stdoutBytes=${Buffer.byteLength(result.stdout, "utf8")}`,
    `stderrBytes=${Buffer.byteLength(result.stderr, "utf8")}`,
  ].join(" ");
}

function formatStringListForLog(values: readonly string[]): string {
  return JSON.stringify(values.map((value) => sanitizeLogText(value, 1_000)));
}

function quoteLogScalar(value: string): string {
  return JSON.stringify(sanitizeLogText(value, 4_000));
}

function formatComposePortsForLog(ports: readonly ComposePublishedPort[]): string {
  return sanitizeJsonForLog(
    ports.map((port) => ({
      service: port.serviceName,
      logical: port.logicalPort,
      actualHost: `${port.actualHostAddress}:${port.actualHostPort}`,
      container: port.containerPort,
      protocol: port.protocol,
      protocolName: port.protocolName,
    })),
    8_000,
  );
}

function formatComposeContainersForLog(containers: readonly ComposeServiceContainer[]): string {
  return sanitizeJsonForLog(
    containers.map((container) => ({
      service: container.serviceName,
      id: container.id,
      name: container.name,
      status: container.status,
      running: container.isRunning,
      published: container.hasPublishedPorts,
    })),
    8_000,
  );
}

function formatVolumeClonesForLog(volumes: readonly VolumeClonePlan[]): string {
  return sanitizeJsonForLog(
    volumes.map((volume) => ({
      kind: volume.sourceKind,
      source: volume.sourceName,
      target: volume.targetVolumeName,
      containerPath: volume.containerPath,
      sourceContainer: volume.sourceContainerId,
    })),
    8_000,
  );
}

function formatVolumeMappingsForLog(volumes: readonly VolumeCloneMapping[]): string {
  return sanitizeJsonForLog(
    volumes.map((volume) => ({
      service: volume.serviceName,
      kind: volume.sourceKind,
      source: volume.sourceName,
      target: volume.targetVolumeName,
      containerPath: volume.containerPath,
      readOnly: volume.readOnly,
    })),
    8_000,
  );
}

function sanitizeJsonForLog(value: unknown, limit: number): string {
  return sanitizeLogText(JSON.stringify(value), limit);
}

function sanitizeLogText(value: string, limit = 4_000): string {
  const escaped = value.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
  if (escaped.length <= limit) {
    return escaped;
  }

  return `${escaped.slice(0, limit)}...<truncated ${escaped.length - limit} chars>`;
}

function findRuntimePublishedPortConflicts(
  rows: readonly RuntimeContainerRow[],
  options: RuntimePublishedPortConflictOptions,
  requestedPorts: readonly ComposePublishedPort[],
): readonly RuntimePublishedPortConflict[] {
  const conflicts: RuntimePublishedPortConflict[] = [];

  for (const row of rows) {
    const portsText = row.Ports?.trim();
    if (portsText === undefined || portsText.length === 0) {
      continue;
    }

    const labels = parseRuntimeLabels(row.Labels);
    const composeProject = readRuntimeLabel(labels, "com.docker.compose.project", "io.podman.compose.project");
    const composeService = readRuntimeLabel(labels, "com.docker.compose.service", "io.podman.compose.service");
    if (
      composeProject === options.attachedProjectName ||
      (composeProject === options.originalProjectName &&
        composeService !== undefined &&
        options.ignoredOriginalServices.has(composeService))
    ) {
      continue;
    }

    const publishedPorts = parseRuntimePublishedPorts(portsText);
    if (publishedPorts.length === 0) {
      continue;
    }

    for (const requested of requestedPorts) {
      const requestedHostPort = requested.logicalPort;
      const conflict = publishedPorts.find(
        (published) =>
          published.protocol === requested.protocol &&
          published.hostPort === requestedHostPort &&
          publishHostsConflict(options.hiddenHostAddress, published.hostAddress),
      );
      if (conflict === undefined) {
        continue;
      }

      conflicts.push({
        requested,
        hostAddress: conflict.hostAddress,
        hostPort: conflict.hostPort,
        ...(readRuntimeContainerName(row) !== undefined ? { containerName: readRuntimeContainerName(row) } : {}),
        ...(composeProject !== undefined ? { composeProject } : {}),
        ...(composeService !== undefined ? { composeService } : {}),
        portsText,
      });
    }
  }

  return conflicts;
}

function parseRuntimePublishedPorts(portsText: string): readonly RuntimePublishedPort[] {
  return portsText
    .split(",")
    .map((part) => part.trim())
    .map(parseRuntimePublishedPort)
    .filter((port): port is RuntimePublishedPort => port !== undefined);
}

function parseRuntimePublishedPort(value: string): RuntimePublishedPort | undefined {
  const arrowIndex = value.indexOf("->");
  if (arrowIndex <= 0) {
    return undefined;
  }

  const hostPort = parseRuntimeHostPort(value.slice(0, arrowIndex));
  const containerPort = parseRuntimeContainerPort(value.slice(arrowIndex + 2));
  if (hostPort === undefined || containerPort === undefined) {
    return undefined;
  }

  return {
    hostAddress: hostPort.hostAddress,
    hostPort: hostPort.hostPort,
    containerPort: containerPort.containerPort,
    protocol: containerPort.protocol,
  };
}

function parseRuntimeHostPort(value: string): { readonly hostAddress: string; readonly hostPort: number } | undefined {
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    const endBracketIndex = trimmed.indexOf("]");
    if (endBracketIndex <= 0 || trimmed[endBracketIndex + 1] !== ":") {
      return undefined;
    }

    const hostPort = Number.parseInt(trimmed.slice(endBracketIndex + 2), 10);
    return isTcpPort(hostPort) ? { hostAddress: trimmed.slice(1, endBracketIndex), hostPort } : undefined;
  }

  const separatorIndex = trimmed.lastIndexOf(":");
  if (separatorIndex < 0) {
    const hostPort = Number.parseInt(trimmed, 10);
    return isTcpPort(hostPort) ? { hostAddress: "", hostPort } : undefined;
  }

  const hostPort = Number.parseInt(trimmed.slice(separatorIndex + 1), 10);
  return isTcpPort(hostPort)
    ? { hostAddress: trimmed.slice(0, separatorIndex), hostPort }
    : undefined;
}

function parseRuntimeContainerPort(value: string): { readonly containerPort: number; readonly protocol: string } | undefined {
  const [portText, rawProtocol] = value.trim().split("/");
  const containerPort = Number.parseInt(portText ?? "", 10);
  const protocol = rawProtocol?.toLowerCase() ?? "tcp";
  return isTcpPort(containerPort) && protocol.length > 0 ? { containerPort, protocol } : undefined;
}

function publishHostsConflict(requestedHost: string, existingHost: string): boolean {
  const requested = normalizeRuntimePublishHost(requestedHost);
  const existing = normalizeRuntimePublishHost(existingHost);
  return requested === existing || requested === "*" || existing === "*";
}

function normalizeRuntimePublishHost(host: string): string {
  const normalized = host.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  return normalized.length === 0 || normalized === "0.0.0.0" || normalized === "::" ? "*" : normalized;
}

function formatRuntimePublishedPortConflict(conflict: RuntimePublishedPortConflict): string {
  const owner = [
    conflict.containerName ?? "unknown-container",
    conflict.composeProject !== undefined ? `project=${conflict.composeProject}` : undefined,
    conflict.composeService !== undefined ? `service=${conflict.composeService}` : undefined,
  ].filter((part): part is string => part !== undefined).join(" ");
  return `${conflict.requested.serviceName}:${conflict.requested.logicalPort}->${conflict.hostAddress || "*"}:${conflict.hostPort} owned by ${owner} (${conflict.portsText})`;
}

function groupPortsByService(
  ports: readonly ComposePublishedPort[],
): ReadonlyMap<string, readonly ComposePublishedPort[]> {
  const grouped = new Map<string, ComposePublishedPort[]>();
  const seen = new Set<string>();

  for (const port of ports) {
    const serviceName = assertNonEmptyString(port.serviceName, "Compose service name");
    const key = `${serviceName}:${port.containerPort}:${port.protocol}`;
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    grouped.set(serviceName, [...(grouped.get(serviceName) ?? []), port]);
  }

  return grouped;
}

function mergeComposePublishedPorts(ports: readonly ComposePublishedPort[]): readonly ComposePublishedPort[] {
  const merged = new Map<string, ComposePublishedPort>();

  for (const port of ports) {
    const key = buildPortKey(port);
    if (!merged.has(key)) {
      merged.set(key, port);
    }
  }

  return [...merged.values()];
}

function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function buildPortKey(port: ComposePublishedPort): string {
  return `${port.serviceName}:${port.containerPort}:${port.protocol}`;
}

function buildLogicalPortLabelKey(containerPort: number, protocol: string): string {
  return `newdlops.portmanager.logical-port.${containerPort}.${protocol}`;
}

function formatHiddenPublishedPort(port: ComposePublishedPort, hostAddress: string, preserveHostPort: boolean): string {
  const hostPort = preserveHostPort ? String(port.logicalPort) : "";
  return `${hostAddress}:${hostPort}:${port.containerPort}/${port.protocol}`;
}

function resolveHiddenPorts(
  attachedProjectName: string,
  originalPorts: readonly ComposePublishedPort[],
  candidates: readonly ContainerServiceCandidate[],
): readonly ComposePublishedPort[] {
  const hiddenPortsByKey = new Map<string, ComposePublishedPort>();

  for (const candidate of candidates) {
    for (const port of candidate.ports) {
      hiddenPortsByKey.set(buildPortKey(port), port);
    }
  }

  return originalPorts.map((originalPort) => {
    const hiddenPort = hiddenPortsByKey.get(buildPortKey(originalPort));
    if (hiddenPort === undefined) {
      throw new Error(
        `Hidden compose project ${attachedProjectName} did not publish ${originalPort.serviceName}:${originalPort.containerPort}/${originalPort.protocol}.`,
      );
    }

    return {
      ...originalPort,
      logicalPort: originalPort.logicalPort,
      actualHostAddress: hiddenPort.actualHostAddress,
      actualHostPort: hiddenPort.actualHostPort,
    };
  });
}

function buildContainerCloneMappings(
  originalContainers: readonly ComposeServiceContainer[],
  hiddenContainers: readonly ComposeServiceContainer[],
): readonly ComposeContainerMutationMapping[] {
  const originalByService = groupBy(originalContainers, (container) => container.serviceName);
  const hiddenByService = groupBy(hiddenContainers, (container) => container.serviceName);
  const mappings: ComposeContainerMutationMapping[] = [];

  for (const [serviceName, originals] of originalByService) {
    const hidden = hiddenByService.get(serviceName) ?? [];
    if (originals.length !== 1 || hidden.length !== 1) {
      continue;
    }

    mappings.push({
      serviceName,
      originalContainerId: originals[0]!.id,
      originalContainerName: originals[0]!.name,
      attachedContainerId: hidden[0]!.id,
      attachedContainerName: hidden[0]!.name,
    });
  }

  return mappings;
}

function buildSupplementalInternalServicePorts(
  activeHiddenServices: readonly string[],
  selectedPorts: readonly ComposePublishedPort[],
  originalContainers: readonly ComposeServiceContainer[],
  inspectedRows: readonly RuntimeContainerInspectRow[],
): readonly ComposePublishedPort[] {
  const selectedServices = new Set(selectedPorts.map((port) => port.serviceName));
  const existingPortKeys = new Set(selectedPorts.map((port) => buildPortKey(port)));
  const inspectedRowsByService = groupInspectRowsByService(originalContainers, inspectedRows);
  const supplementalPorts: ComposePublishedPort[] = [];

  for (const serviceName of activeHiddenServices) {
    if (selectedServices.has(serviceName)) {
      continue;
    }

    const exposedPorts = uniqueNumbers(
      (inspectedRowsByService.get(serviceName) ?? []).flatMap((row) =>
        parseInfrastructureExposedTcpPorts(serviceName, row.Config?.ExposedPorts),
      ),
    );
    const internalPorts = exposedPorts.length > 0 ? exposedPorts : inferDefaultInfrastructurePorts(serviceName);
    for (const port of internalPorts) {
      const supplementalPort: ComposePublishedPort = {
        serviceName,
        logicalPort: port,
        actualHostAddress: "127.0.0.1",
        actualHostPort: port,
        containerPort: port,
        protocol: "tcp",
        protocolName: inferInfrastructureProtocolName(port),
      };
      const key = buildPortKey(supplementalPort);
      if (existingPortKeys.has(key)) {
        continue;
      }

      existingPortKeys.add(key);
      supplementalPorts.push(supplementalPort);
    }
  }

  return supplementalPorts;
}

function groupInspectRowsByService(
  containers: readonly ComposeServiceContainer[],
  inspectedRows: readonly RuntimeContainerInspectRow[],
): ReadonlyMap<string, readonly RuntimeContainerInspectRow[]> {
  const grouped = new Map<string, RuntimeContainerInspectRow[]>();

  for (const row of inspectedRows) {
    const selectedContainer = findInspectedServiceContainer(row, containers);
    const serviceName = findInspectServiceName(row) ?? selectedContainer?.serviceName;
    if (serviceName === undefined) {
      continue;
    }

    grouped.set(serviceName, [...(grouped.get(serviceName) ?? []), row]);
  }

  return grouped;
}

function parseInfrastructureExposedTcpPorts(
  serviceName: string,
  exposedPorts: Record<string, unknown> | undefined,
): readonly number[] {
  if (exposedPorts === undefined) {
    return [];
  }

  return Object.keys(exposedPorts)
    .map(parseExposedTcpPortKey)
    .filter((port): port is number => port !== undefined && isInfrastructurePortForService(serviceName, port));
}

function parseExposedTcpPortKey(key: string): number | undefined {
  const [portText, protocol] = key.split("/");
  const port = Number.parseInt(portText ?? "", 10);
  return protocol === "tcp" && isTcpPort(port) ? port : undefined;
}

function inferDefaultInfrastructurePorts(serviceName: string): readonly number[] {
  const normalized = serviceName.toLowerCase().replace(/[-_]+/g, " ");
  if (/\b(postgres|postgresql|db|database)\b/.test(normalized)) {
    return [5432];
  }
  if (/\b(mysql|mariadb)\b/.test(normalized)) {
    return [3306];
  }
  if (/\b(redis)\b/.test(normalized)) {
    return [6379];
  }
  if (/\b(rabbitmq|amqp)\b/.test(normalized)) {
    return [5671, 5672, 15672];
  }
  if (/\b(mqtt)\b/.test(normalized)) {
    return [1883, 8883];
  }
  if (/\b(kafka)\b/.test(normalized)) {
    return [9092];
  }
  if (/\b(nats)\b/.test(normalized)) {
    return [4222];
  }
  if (/\b(mongo|mongodb)\b/.test(normalized)) {
    return [27017];
  }
  if (/\b(elastic|elasticsearch|opensearch)\b/.test(normalized)) {
    return [9200, 9300];
  }

  return [];
}

function isInfrastructurePortForService(serviceName: string, port: number): boolean {
  if (inferInfrastructureProtocolName(port) === undefined) {
    return false;
  }

  const defaultPorts = inferDefaultInfrastructurePorts(serviceName);
  return defaultPorts.length === 0 || defaultPorts.includes(port);
}

function inferInfrastructureProtocolName(port: number): string | undefined {
  switch (port) {
    case 5432:
      return "postgresql";
    case 3306:
      return "mysql";
    case 6379:
      return "redis";
    case 5671:
      return "amqps";
    case 5672:
      return "amqp";
    case 15672:
      return "rabbitmq-management";
    case 1883:
      return "mqtt";
    case 4222:
      return "nats";
    case 8883:
      return "mqtts";
    case 9092:
      return "kafka";
    case 27017:
      return "mongodb";
    case 9200:
    case 9300:
      return "elasticsearch";
    case 50051:
      return "grpc";
    default:
      return undefined;
  }
}

function isRunningComposeServiceContainer(container: ComposeServiceContainer): boolean {
  return container.isRunning;
}

function isRunningStatus(value: string | undefined): boolean {
  const status = value?.trim().toLowerCase();
  if (status === undefined || status.length === 0) {
    return true;
  }

  if (
    status.startsWith("exited") ||
    status.startsWith("created") ||
    status.startsWith("dead") ||
    status.startsWith("removing")
  ) {
    return false;
  }

  return status.startsWith("up") || status.includes("running");
}

function buildRenameContainerNameSources(
  state: ComposePortMutationState,
  currentContainers: readonly ComposeServiceContainer[],
): readonly ComposeServiceContainer[] {
  const serviceSet = new Set(state.services);
  const mappingSources =
    state.containerMappings
      ?.filter(
        (mapping) =>
          serviceSet.has(mapping.serviceName) &&
          !mapping.serviceName.startsWith("__portmanager_alias__:") &&
          mapping.originalContainerId.trim().length > 0 &&
          mapping.originalContainerName.trim().length > 0,
      )
      .map((mapping) => ({
        id: mapping.originalContainerId,
        name: mapping.originalContainerName,
        serviceName: mapping.serviceName,
        hasPublishedPorts: false,
        isRunning: true,
      })) ?? [];

  return mappingSources.length > 0 ? mappingSources : currentContainers;
}

function buildRenamedMutationState(
  state: ComposePortMutationState,
  attachedProjectName: string,
  overrideFile: string,
  hiddenPorts: readonly ComposePublishedPort[],
  containerMappings: readonly ComposeContainerMutationMapping[],
): ComposePortMutationState {
  const mergedContainerMappings = mergeComposeContainerMappingLineage(
    state.containerMappings ?? [],
    containerMappings,
  );

  return {
    mode: state.mode,
    runtime: state.runtime,
    originalProjectName: state.originalProjectName,
    attachedProjectName,
    ...(state.workingDirectory !== undefined ? { workingDirectory: state.workingDirectory } : {}),
    composeFiles: state.composeFiles,
    services: state.services,
    overrideFile,
    originalPorts: state.originalPorts,
    hiddenPorts,
    ...(mergedContainerMappings.length > 0 ? { containerMappings: mergedContainerMappings } : {}),
    ...(state.clonedVolumeNames !== undefined ? { clonedVolumeNames: state.clonedVolumeNames } : {}),
    ...(state.clonedVolumes !== undefined ? { clonedVolumes: state.clonedVolumes } : {}),
  };
}

function buildRestoredOverrideServices(
  state: ComposePortMutationState,
  definedServices: readonly string[],
): readonly string[] {
  if (state.mode === "in-place") {
    return uniqueStrings(state.services);
  }

  return uniqueStrings([...definedServices, ...state.services]);
}

function buildRestoredDisabledOverrideServices(
  state: ComposePortMutationState,
  overrideServices: readonly string[],
): readonly string[] {
  if (state.mode === "in-place") {
    return [];
  }

  const attachedServices = new Set(state.services);
  return overrideServices.filter((service) => !attachedServices.has(service));
}

function buildCloneContainerNameMapFromMutation(
  state: ComposePortMutationState,
): ReadonlyMap<string, string> {
  const cloneContainerNames = new Map<string, string>();

  for (const mapping of state.containerMappings ?? []) {
    const attachedContainerName = normalizeContainerNameText(mapping.attachedContainerName);
    const attachedContainerId = normalizeContainerNameText(mapping.attachedContainerId);
    const originalContainerName = normalizeContainerNameText(mapping.originalContainerName);
    if (
      mapping.serviceName.startsWith("__portmanager_alias__:") ||
      attachedContainerName.length === 0 ||
      attachedContainerName === originalContainerName ||
      isContainerIdLikeContainerName(attachedContainerName, attachedContainerId)
    ) {
      continue;
    }

    cloneContainerNames.set(mapping.serviceName, attachedContainerName);
  }

  return cloneContainerNames;
}

function buildRestoredCloneContainerNames(
  state: ComposePortMutationState,
  serviceContainerNameSot: ReadonlyMap<string, string>,
  preferredNames: ReadonlyMap<string, string>,
  liveContainers: readonly ComposeServiceContainer[],
  reservations: RuntimeNameReservations,
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  const occupiedNames = new Set([...reservations.containerNames].map((name) => normalizeContainerNameText(name)));
  const liveByService = groupBy(liveContainers, (container) => container.serviceName);

  for (const serviceName of state.services) {
    const liveContainerName =
      selectUniqueLiveContainerName(liveByService.get(serviceName) ?? []) ??
      selectReservedContainerNameForService(reservations, state.attachedProjectName, serviceName);
    if (liveContainerName !== undefined) {
      occupiedNames.add(liveContainerName);
      if (!isGeneratedComposeContainerName(liveContainerName, state.attachedProjectName)) {
        names.set(serviceName, liveContainerName);
      }
      continue;
    }

    const preferredName = normalizeContainerNameText(preferredNames.get(serviceName) ?? "");
    if (preferredName.length === 0 || isGeneratedComposeContainerName(preferredName, state.attachedProjectName)) {
      continue;
    }

    if (!occupiedNames.has(preferredName)) {
      names.set(serviceName, preferredName);
      occupiedNames.add(preferredName);
      continue;
    }

    const fallbackBaseName = restoredCloneContainerNameBase(serviceName, state, serviceContainerNameSot);
    if (fallbackBaseName === undefined) {
      continue;
    }

    const nextName = buildAvailableConflictingCloneContainerName(
      fallbackBaseName,
      state.attachedProjectName,
      occupiedNames,
    );
    names.set(serviceName, nextName);
    occupiedNames.add(nextName);
  }

  return names;
}

function restoreNeedsRuntimeNameReservations(
  state: ComposePortMutationState,
  preferredNames: ReadonlyMap<string, string>,
  liveContainers: readonly ComposeServiceContainer[],
): boolean {
  const liveByService = groupBy(liveContainers, (container) => container.serviceName);

  for (const serviceName of state.services) {
    const preferredName = normalizeContainerNameText(preferredNames.get(serviceName) ?? "");
    if (preferredName.length === 0) {
      continue;
    }
    if (selectUniqueLiveContainerName(liveByService.get(serviceName) ?? []) !== undefined) {
      continue;
    }

    return true;
  }

  return false;
}

function selectReservedContainerNameForService(
  reservations: RuntimeNameReservations,
  attachedProjectName: string,
  serviceName: string,
): string | undefined {
  const matches: RuntimeContainerReservation[] = [];

  for (const reservationList of reservations.containersByName.values()) {
    for (const reservation of reservationList) {
      if (
        reservation.composeProjectName === attachedProjectName &&
        reservation.composeServiceName === serviceName
      ) {
        matches.push(reservation);
      }
    }
  }

  if (matches.length !== 1) {
    return undefined;
  }

  return normalizeContainerNameText(matches[0]!.name);
}

function selectUniqueLiveContainerName(containers: readonly ComposeServiceContainer[]): string | undefined {
  if (containers.length !== 1) {
    return undefined;
  }

  const containerName = normalizeContainerNameText(containers[0]!.name);
  return containerName.length === 0 ? undefined : containerName;
}

function restoredCloneContainerNameBase(
  serviceName: string,
  state: ComposePortMutationState,
  serviceContainerNameSot: ReadonlyMap<string, string>,
): string | undefined {
  const sotName = normalizeContainerNameText(serviceContainerNameSot.get(serviceName) ?? "");
  if (sotName.length > 0) {
    return sotName;
  }

  const mapping = state.containerMappings?.find(
    (candidate) =>
      candidate.serviceName === serviceName &&
      !candidate.serviceName.startsWith("__portmanager_alias__:"),
  );
  const originalContainerName = normalizeContainerNameText(mapping?.originalContainerName ?? "");
  return originalContainerName.length === 0 ? undefined : originalContainerName;
}

function isContainerIdLikeContainerName(containerName: string, containerId: string): boolean {
  if (containerName.length === 0) {
    return false;
  }

  // Recovered mappings can contain a Docker id where a Compose container name
  // should be. Never write that id back into a generated override.
  if (
    containerId.length > 0 &&
    (containerId.startsWith(containerName) || containerName.startsWith(containerId))
  ) {
    return true;
  }

  return /^[a-f0-9]{12,64}$/i.test(containerName);
}

function buildServiceMountsFromPersistedCloneVolumes(
  clonedVolumes: readonly ComposeVolumeMutationMapping[] | undefined,
): ReadonlyMap<string, readonly ComposeServiceMount[]> {
  const serviceMounts = new Map<string, ComposeServiceMount[]>();

  for (const mapping of clonedVolumes ?? []) {
    const mounts = serviceMounts.get(mapping.serviceName) ?? [];
    mounts.push({
      type: "volume",
      sourceKey: buildVolumeSourceKey(mapping.targetVolumeName),
      volumeName: mapping.targetVolumeName,
      originalVolumeName: mapping.sourceName,
      target: mapping.containerPath,
      readOnly: mapping.readOnly,
    });
    serviceMounts.set(mapping.serviceName, mounts);
  }

  return serviceMounts;
}

/**
 * Treats a copied attachment's clone volumes as the next copy source.
 *
 * When the source hidden project has no containers left to inspect, the durable
 * mutation state is the only place that still identifies the volume holding the
 * user's data. The next clone must copy from that target volume, not from the
 * original host-project volume name recorded for restore diagnostics.
 */
function buildServiceMountsFromCopySourceVolumes(
  clonedVolumes: readonly ComposeVolumeMutationMapping[] | undefined,
  serviceNames: readonly string[],
): ReadonlyMap<string, readonly ComposeServiceMount[]> {
  const serviceNameSet = new Set(serviceNames);
  const serviceMounts = new Map<string, ComposeServiceMount[]>();

  for (const mapping of clonedVolumes ?? []) {
    if (!serviceNameSet.has(mapping.serviceName)) {
      continue;
    }

    const mounts = serviceMounts.get(mapping.serviceName) ?? [];
    mounts.push({
      type: "volume",
      sourceKey: buildVolumeSourceKey(mapping.targetVolumeName),
      volumeName: mapping.targetVolumeName,
      originalVolumeName: mapping.targetVolumeName,
      target: mapping.containerPath,
      readOnly: mapping.readOnly,
    });
    serviceMounts.set(mapping.serviceName, mounts);
  }

  return serviceMounts;
}

function mergeRestoredServiceMounts(
  liveMounts: ReadonlyMap<string, readonly ComposeServiceMount[]> | undefined,
  persistedCloneMounts: ReadonlyMap<string, readonly ComposeServiceMount[]>,
): ReadonlyMap<string, readonly ComposeServiceMount[]> {
  if (liveMounts === undefined) {
    return persistedCloneMounts;
  }
  if (persistedCloneMounts.size === 0) {
    return liveMounts;
  }

  const serviceMounts = new Map<string, readonly ComposeServiceMount[]>();
  const serviceNames = uniqueStrings([...liveMounts.keys(), ...persistedCloneMounts.keys()]);

  for (const serviceName of serviceNames) {
    const persistedMounts = persistedCloneMounts.get(serviceName) ?? [];
    const persistedTargets = new Set(persistedMounts.map((mount) => mount.target));
    const mergedMounts = [
      ...(liveMounts.get(serviceName) ?? []).filter((mount) => !persistedTargets.has(mount.target)),
      ...persistedMounts,
    ];
    if (mergedMounts.length > 0) {
      serviceMounts.set(serviceName, mergedMounts);
    }
  }

  return serviceMounts;
}

/**
 * A Compose copy for another Git worktree must not keep source-code bind mounts
 * pointed at the original checkout. Named volumes and machine-external bind
 * paths stay unchanged; only paths owned by the source worktree are rebased.
 */
function remapComposeBindMounts(
  serviceMounts: ReadonlyMap<string, readonly ComposeServiceMount[]>,
  mapping: WorkspacePathMapping | undefined,
): ReadonlyMap<string, readonly ComposeServiceMount[]> {
  if (mapping === undefined) {
    return serviceMounts;
  }

  const remapped = new Map<string, readonly ComposeServiceMount[]>();
  for (const [serviceName, mounts] of serviceMounts) {
    remapped.set(
      serviceName,
      mounts.map((mount) =>
        mount.type === "bind"
          ? { ...mount, source: remapWorkspacePath(mount.source, mapping) }
          : mount,
      ),
    );
  }
  return remapped;
}

function buildCloneContainerNames(
  originalProjectName: string,
  attachedProjectName: string,
  originalContainers: readonly ComposeServiceContainer[],
  serviceContainerNameSot: ReadonlyMap<string, string>,
  occupiedContainerNames: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const reservedNames = new Set(
    [...occupiedContainerNames]
      .map((name) => normalizeContainerNameText(name))
      .filter((name) => name.length > 0),
  );
  const names = new Map<string, string>();
  for (const [serviceName, containerName] of serviceContainerNameSot) {
    const normalizedSotName = normalizeContainerNameText(containerName);
    if (normalizedSotName.length === 0) {
      continue;
    }

    const cloneContainerName = buildAvailableConflictingCloneContainerName(
      normalizedSotName,
      attachedProjectName,
      reservedNames,
    );
    names.set(serviceName, cloneContainerName);
    reservedNames.add(normalizeContainerNameText(cloneContainerName));
  }
  const originalByService = groupBy(originalContainers, (container) => container.serviceName);

  for (const [serviceName, containers] of originalByService) {
    if (names.has(serviceName)) {
      continue;
    }
    if (containers.length !== 1) {
      continue;
    }

    const cloneContainerName = buildCloneContainerName(
      originalProjectName,
      attachedProjectName,
      containers[0]!.name,
      serviceContainerNameSot.get(serviceName),
      reservedNames,
    );
    if (cloneContainerName !== undefined) {
      names.set(serviceName, cloneContainerName);
      reservedNames.add(normalizeContainerNameText(cloneContainerName));
    }
  }

  return names;
}

function buildCloneContainerName(
  originalProjectName: string,
  attachedProjectName: string,
  originalContainerName: string,
  serviceContainerNameSot: string | undefined,
  occupiedContainerNames: ReadonlySet<string>,
): string | undefined {
  const normalizedOriginalName = normalizeContainerNameText(originalContainerName);
  if (serviceContainerNameSot !== undefined) {
    const normalizedSotName = normalizeContainerNameText(serviceContainerNameSot);
    if (normalizedSotName.length === 0) {
      return undefined;
    }

    return buildAvailableConflictingCloneContainerName(
      normalizedSotName,
      attachedProjectName,
      occupiedContainerNames,
    );
  }

  if (normalizedOriginalName.length === 0 || isGeneratedComposeContainerName(normalizedOriginalName, originalProjectName)) {
    return undefined;
  }

  // If runtime labels did not include readable compose files, a non-generated
  // container name is the best available SOT. Docker reserves stopped container
  // names globally, so the hidden clone receives a compose-project suffix only
  // when it would otherwise collide with the source container.
  return buildAvailableConflictingCloneContainerName(normalizedOriginalName, attachedProjectName, occupiedContainerNames);
}

function isGeneratedComposeContainerName(
  containerName: string,
  originalProjectName: string,
): boolean {
  const normalizedName = containerName.trim().replace(/^\/+/, "");
  const originalProject = sanitizeContainerNameSegment(originalProjectName);
  if (normalizedName.length === 0 || originalProject === undefined) {
    return false;
  }

  for (const separator of ["-", "_"]) {
    const prefix = `${originalProject}${separator}`;
    if (normalizedName.startsWith(prefix)) {
      const generatedSuffix = normalizedName.slice(prefix.length);
      if (isComposeGeneratedContainerSuffix(generatedSuffix)) {
        return true;
      }
    }
  }

  return false;
}

function normalizeContainerNameText(value: string): string {
  return value.trim().replace(/^\/+/, "");
}

function buildConflictingCloneContainerName(containerName: string, attachedProjectName: string): string {
  const suffixSegment = sanitizeContainerNameSegment(attachedProjectName) ?? "compose";
  const suffix = `-${suffixSegment}`;
  const maxLength = 120;
  const baseLength = Math.max(1, maxLength - suffix.length);
  const baseName = trimContainerName(containerName, baseLength).replace(/[_.-]+$/g, "") || "compose-container";

  return trimContainerName(`${baseName}${suffix}`, maxLength);
}

function buildAvailableConflictingCloneContainerName(
  containerName: string,
  attachedProjectName: string,
  occupiedContainerNames: ReadonlySet<string>,
): string {
  const candidate = buildConflictingCloneContainerName(containerName, attachedProjectName);
  if (!occupiedContainerNames.has(candidate)) {
    return candidate;
  }

  // The network/project suffix can collide when a cloned project is copied to a
  // second network with the same attached project name. Keep the readable base
  // and add the smallest deterministic ordinal that Docker has not reserved.
  for (let ordinal = 2; ordinal < 1000; ordinal += 1) {
    const ordinalCandidate = appendContainerNameCollisionOrdinal(candidate, ordinal);
    if (!occupiedContainerNames.has(ordinalCandidate)) {
      return ordinalCandidate;
    }
  }

  const fallbackOrdinal = createHash("sha1")
    .update(`${containerName}\0${attachedProjectName}\0${[...occupiedContainerNames].sort().join("\0")}`)
    .digest("hex")
    .slice(0, 8);
  return appendContainerNameCollisionOrdinal(candidate, fallbackOrdinal);
}

function appendContainerNameCollisionOrdinal(containerName: string, ordinal: number | string): string {
  const suffix = `-${ordinal}`;
  const maxLength = 120;
  const baseLength = Math.max(1, maxLength - suffix.length);
  const baseName = trimContainerName(containerName, baseLength).replace(/[_.-]+$/g, "") || "compose-container";

  return trimContainerName(`${baseName}${suffix}`, maxLength);
}

function isComposeGeneratedContainerSuffix(value: string): boolean {
  const hyphenReplicaSeparatorIndex = value.lastIndexOf("-");
  const underscoreReplicaSeparatorIndex = value.lastIndexOf("_");
  const replicaSeparatorIndex = Math.max(hyphenReplicaSeparatorIndex, underscoreReplicaSeparatorIndex);
  if (replicaSeparatorIndex <= 0) {
    return false;
  }

  return /^[1-9][0-9]*$/.test(value.slice(replicaSeparatorIndex + 1));
}

function groupBy<T>(values: readonly T[], keyForValue: (value: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();

  for (const value of values) {
    const key = keyForValue(value);
    grouped.set(key, [...(grouped.get(key) ?? []), value]);
  }

  return grouped;
}

function buildAttachedProjectName(
  networkName: string,
  originalProjectName: string,
  networkIdentity?: string,
): string {
  const networkSegment = sanitizeComposeProjectSegment(networkName) ?? "network";
  const originalSegment = sanitizeComposeProjectSegment(originalProjectName) ?? "compose";
  const hashSource = networkIdentity === undefined ? networkName : `${networkName}\0${networkIdentity}`;
  const hash = createHash("sha1").update(`${hashSource}\0${originalProjectName}`).digest("hex").slice(0, 8);
  const prefix = trimProjectName(`${networkSegment}-${originalSegment}`, 52);

  // Network name stays first for Docker UI discoverability; the hash prevents
  // copied networks and duplicate source projects from sharing a project.
  return `${prefix}-${hash}`;
}

function buildAttachedProjectCollisionName(baseName: string, suffix: string): string {
  return `${trimProjectName(baseName, 52)}-${suffix}`;
}

async function readComposeConfiguredProjectName(composeFile: string): Promise<string | undefined> {
  const text = await fs.readFile(composeFile, "utf8").catch(() => undefined);
  if (text === undefined) {
    return undefined;
  }

  return parseComposeConfiguredProjectName(text);
}

/**
 * Reads every service key declared in the compose files without running Compose.
 *
 * `compose config --services` hides services behind inactive profiles, so it
 * cannot tell "removed" from "profile not enabled". Raw `services:` keys include
 * profile services. The result is `undefined` whenever the files cannot fully
 * describe the service set (unreadable file, top-level `include:` that pulls
 * services from other files); callers must then keep every persisted service.
 */
async function readComposeDeclaredServiceNames(
  composeFiles: readonly string[],
): Promise<ReadonlySet<string> | undefined> {
  if (composeFiles.length === 0) {
    return undefined;
  }

  const names = new Set<string>();
  for (const composeFile of composeFiles) {
    const text = await fs.readFile(composeFile, "utf8").catch(() => undefined);
    const declared = text === undefined ? undefined : parseComposeDeclaredServiceNames(text);
    if (declared === undefined) {
      return undefined;
    }

    for (const serviceName of declared) {
      names.add(serviceName);
    }
  }

  return names;
}

/**
 * Collects block-style keys directly under top-level `services:`. Shapes this
 * line scanner cannot read with certainty (flow-style `services: {...}`,
 * top-level `include:`) return `undefined` instead of a partial list, because
 * a missing name would be treated as a removed service.
 */
function parseComposeDeclaredServiceNames(text: string): ReadonlySet<string> | undefined {
  const names = new Set<string>();
  let inServices = false;
  let serviceIndent: number | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    if (/^\s*(?:#.*)?$/.test(rawLine)) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();
    if (indent === 0) {
      if (/^include\s*:/.test(trimmed)) {
        return undefined;
      }
      if (/^services\s*:/.test(trimmed) && !/^services\s*:\s*(?:#.*)?$/.test(trimmed)) {
        return undefined;
      }
      inServices = /^services\s*:/.test(trimmed);
      serviceIndent = undefined;
      continue;
    }
    if (!inServices) {
      continue;
    }

    serviceIndent ??= indent;
    if (indent !== serviceIndent) {
      continue;
    }

    const separatorIndex = rawLine.indexOf(":", indent);
    const serviceName = separatorIndex < 0 ? undefined : parseYamlMapKey(rawLine.slice(indent, separatorIndex));
    if (serviceName === undefined || serviceName.startsWith("<<")) {
      continue;
    }
    names.add(serviceName);
  }

  return names;
}

async function readComposeServiceContainerNames(
  composeFiles: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const names = new Map<string, string>();

  for (const composeFile of composeFiles) {
    const text = await fs.readFile(composeFile, "utf8").catch(() => undefined);
    if (text === undefined) {
      continue;
    }

    for (const [serviceName, containerName] of parseComposeServiceContainerNames(text)) {
      if (containerName === undefined) {
        names.delete(serviceName);
        continue;
      }

      names.set(serviceName, containerName);
    }
  }

  return names;
}

function parseComposeConfiguredProjectName(text: string): string | undefined {
  for (const rawLine of text.split(/\r?\n/)) {
    if (/^\s/.test(rawLine)) {
      continue;
    }

    const match = /^name\s*:\s*(.*)$/.exec(rawLine);
    if (match === null) {
      continue;
    }

    return parseYamlScalarString(match[1] ?? "");
  }

  return undefined;
}

function parseComposeServiceContainerNames(text: string): ReadonlyMap<string, string | undefined> {
  const names = new Map<string, string | undefined>();
  let inServices = false;
  let serviceIndent: number | undefined;
  let currentService: string | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    if (/^\s*(?:#.*)?$/.test(rawLine)) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();
    if (indent === 0) {
      inServices = /^services\s*:\s*(?:#.*)?$/.test(trimmed);
      serviceIndent = undefined;
      currentService = undefined;
      continue;
    }
    if (!inServices) {
      continue;
    }

    const separatorIndex = rawLine.indexOf(":", indent);
    if (separatorIndex < 0) {
      continue;
    }

    if (serviceIndent === undefined) {
      serviceIndent = indent;
    }
    if (indent === serviceIndent) {
      currentService = parseYamlMapKey(rawLine.slice(indent, separatorIndex));
      continue;
    }
    if (currentService === undefined || indent <= serviceIndent) {
      continue;
    }

    const key = parseYamlMapKey(rawLine.slice(indent, separatorIndex));
    if (key !== "container_name") {
      continue;
    }

    names.set(currentService, parseYamlScalarString(rawLine.slice(separatorIndex + 1)));
  }

  return names;
}

function parseYamlMapKey(value: string): string | undefined {
  return parseYamlScalarString(value);
}

function parseYamlScalarString(value: string): string | undefined {
  const scalar = stripYamlInlineComment(value).trim();
  if (scalar.length === 0 || scalar === "~" || /^null$/i.test(scalar)) {
    return undefined;
  }

  if (scalar.startsWith("'")) {
    const closingIndex = scalar.indexOf("'", 1);
    return closingIndex <= 0 ? undefined : scalar.slice(1, closingIndex).replace(/''/g, "'").trim() || undefined;
  }

  if (scalar.startsWith('"')) {
    const closingIndex = findClosingDoubleQuote(scalar);
    if (closingIndex <= 0) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(scalar.slice(0, closingIndex + 1));
      return typeof parsed === "string" && parsed.trim().length > 0 ? parsed.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  if (/^[>|[{]/.test(scalar)) {
    return undefined;
  }

  return scalar.trim();
}

function stripYamlInlineComment(value: string): string {
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    const previous = index === 0 ? "" : value[index - 1];
    if (character === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (character === '"' && !inSingleQuote && previous !== "\\") {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (character === "#" && !inSingleQuote && !inDoubleQuote && (index === 0 || /\s/.test(previous))) {
      return value.slice(0, index);
    }
  }

  return value;
}

function findClosingDoubleQuote(value: string): number {
  for (let index = 1; index < value.length; index += 1) {
    if (value[index] === '"' && value[index - 1] !== "\\") {
      return index;
    }
  }

  return -1;
}

function appendServiceMount(lines: string[], mount: ComposeServiceMount): void {
  switch (mount.type) {
    case "volume":
      lines.push("      - type: volume");
      lines.push(`        source: ${quoteYamlString(mount.sourceKey)}`);
      lines.push(`        target: ${quoteYamlString(mount.target)}`);
      if (mount.readOnly) {
        lines.push("        read_only: true");
      }
      return;
    case "bind":
      lines.push("      - type: bind");
      lines.push(`        source: ${quoteYamlString(mount.source)}`);
      lines.push(`        target: ${quoteYamlString(mount.target)}`);
      if (mount.readOnly) {
        lines.push("        read_only: true");
      }
      return;
    case "tmpfs":
      lines.push("      - type: tmpfs");
      lines.push(`        target: ${quoteYamlString(mount.target)}`);
      if (mount.readOnly) {
        lines.push("        read_only: true");
      }
      return;
  }
}

function collectVolumeNames(
  serviceMounts: ReadonlyMap<string, readonly ComposeServiceMount[]>,
): ReadonlyMap<string, string> {
  const volumeNames = new Map<string, string>();

  for (const mounts of serviceMounts.values()) {
    for (const mount of mounts) {
      if (mount.type === "volume") {
        volumeNames.set(mount.sourceKey, mount.volumeName);
      }
    }
  }

  return volumeNames;
}

async function buildVolumeClonePlan(
  attachedProjectName: string,
  cloneRunId: string,
  serviceMounts: ReadonlyMap<string, readonly ComposeServiceMount[]>,
  statefulServiceNames: ReadonlySet<string>,
  workspacePathMapping?: WorkspacePathMapping,
): Promise<{
  readonly serviceMounts: ReadonlyMap<string, readonly ComposeServiceMount[]>;
  readonly volumeClones: readonly VolumeClonePlan[];
  readonly volumeMappings: readonly VolumeCloneMapping[];
}> {
  const clonedBySource = new Map<string, string>();
  const volumeClones: VolumeClonePlan[] = [];
  const volumeMappings: VolumeCloneMapping[] = [];
  const clonedServiceMounts = new Map<string, readonly ComposeServiceMount[]>();

  for (const [serviceName, mounts] of serviceMounts) {
    const shouldRejectUncloneableBindMounts = statefulServiceNames.has(serviceName);
    clonedServiceMounts.set(
      serviceName,
      await Promise.all(
        mounts.map(async (mount) => {
          if (mount.type === "volume") {
            const clonedMount = cloneVolumeBackedMount(
              attachedProjectName,
              cloneRunId,
              mount,
              serviceName,
              "volume",
              mount.originalVolumeName,
              clonedBySource,
              volumeClones,
              volumeMappings,
            );

            return clonedMount;
          }

          if (mount.type === "bind") {
            const isTargetWorktreeBind =
              workspacePathMapping !== undefined &&
              isPathInsideWorkspace(mount.source, workspacePathMapping.targetRoot);
            // Source/config binds need to follow edits in the new checkout.
            // Writable mounts of stateful services remain point-in-time volume
            // copies so two worktrees never write the same database directory.
            if (isTargetWorktreeBind && (mount.readOnly || !statefulServiceNames.has(serviceName))) {
              return { ...mount, sourceContainerId: undefined };
            }
            const cloneableBindMount = await resolveCloneableBindMount(serviceName, mount, {
              failWhenUncloneable: shouldRejectUncloneableBindMounts,
            });
            if (cloneableBindMount === undefined) {
              return mount;
            }

            return cloneVolumeBackedMount(
              attachedProjectName,
              cloneRunId,
              {
                type: "volume",
                sourceKey: buildVolumeSourceKey(mount.source),
                volumeName: mount.source,
                originalVolumeName: mount.source,
                target: mount.target,
                readOnly: mount.readOnly,
                ...(mount.sourceContainerId !== undefined ? { sourceContainerId: mount.sourceContainerId } : {}),
              },
              serviceName,
              "bind",
              mount.source,
              clonedBySource,
              volumeClones,
              volumeMappings,
            );
          }

          return mount;
        }),
      ),
    );
  }

  return {
    serviceMounts: clonedServiceMounts,
    volumeClones,
    volumeMappings,
  };
}

function cloneVolumeBackedMount(
  attachedProjectName: string,
  cloneRunId: string,
  mount: ComposeVolumeMount,
  serviceName: string,
  sourceKind: "volume" | "bind",
  sourceName: string,
  clonedBySource: Map<string, string>,
  volumeClones: VolumeClonePlan[],
  volumeMappings: VolumeCloneMapping[],
): ComposeVolumeMount {
  const sourceIdentity = `${sourceKind}:${sourceName}`;
  let targetVolumeName = clonedBySource.get(sourceIdentity);
  if (targetVolumeName === undefined) {
    targetVolumeName = buildClonedVolumeName(attachedProjectName, sourceIdentity, cloneRunId);
    clonedBySource.set(sourceIdentity, targetVolumeName);
    volumeClones.push({
      sourceKind,
      sourceName,
      targetVolumeName,
      containerPath: mount.target,
      ...(mount.sourceContainerId !== undefined ? { sourceContainerId: mount.sourceContainerId } : {}),
    });
  }

  volumeMappings.push({
    serviceName,
    sourceKind,
    sourceName,
    targetVolumeName,
    containerPath: mount.target,
    readOnly: mount.readOnly,
  });

  return {
    ...mount,
    sourceKey: buildVolumeSourceKey(targetVolumeName),
    volumeName: targetVolumeName,
  };
}

async function resolveCloneableBindMount(
  serviceName: string,
  mount: ComposeBindMount,
  options: { readonly failWhenUncloneable: boolean },
): Promise<ComposeBindMount | undefined> {
  const stat = await fs.stat(mount.source).catch(() => undefined);
  if (stat === undefined) {
    if (options.failWhenUncloneable) {
      throw new Error(`Compose service ${serviceName} bind mount ${mount.source} does not exist and cannot be safely cloned.`);
    }
    return undefined;
  }
  if (!stat.isDirectory()) {
    if (options.failWhenUncloneable) {
      throw new Error(
        `Compose service ${serviceName} bind mount ${mount.source} targets ${mount.target}, but file bind mounts cannot be safely cloned into an isolated volume.`,
      );
    }
    return undefined;
  }

  return mount;
}

function buildVolumeMutationMappings(volumeMappings: readonly VolumeCloneMapping[]): readonly ComposeVolumeMutationMapping[] {
  return volumeMappings.map((mapping) => ({ ...mapping }));
}

function buildClonedVolumeName(attachedProjectName: string, originalVolumeName: string, cloneRunId: string): string {
  const projectSegment = sanitizeComposeProjectSegment(attachedProjectName) ?? "compose";
  const hash = createHash("sha1").update(originalVolumeName).digest("hex").slice(0, 12);

  return trimProjectName(`pm-${projectSegment}-${hash}-${cloneRunId}`, 120);
}

function findStatefulCloneServices(
  serviceNames: readonly string[],
  ports: readonly ComposePublishedPort[],
  serviceMounts: ReadonlyMap<string, readonly ComposeServiceMount[]>,
): readonly string[] {
  const riskyServices = new Set<string>();
  const portsByService = groupBy(ports, (port) => port.serviceName);

  for (const serviceName of serviceNames) {
    const mounts = serviceMounts.get(serviceName) ?? [];
    if (mounts.length === 0) {
      continue;
    }

    if (looksStatefulServiceName(serviceName) || (portsByService.get(serviceName) ?? []).some(looksStatefulService)) {
      riskyServices.add(serviceName);
    }
  }

  return [...riskyServices].sort();
}

function assertHiddenPortsAreIsolated(
  hiddenPorts: readonly ComposePublishedPort[],
  originalPorts: readonly ComposePublishedPort[],
): void {
  const originalPortsByKey = new Map(originalPorts.map((port) => [buildPortKey(port), port]));
  const leakedPorts = hiddenPorts.filter((port) => {
    if (!isLocalHostAddress(port.actualHostAddress)) {
      return false;
    }

    const originalPort = originalPortsByKey.get(buildPortKey(port));
    return port.actualHostPort === port.logicalPort || port.actualHostPort === originalPort?.actualHostPort;
  });

  if (leakedPorts.length === 0) {
    return;
  }

  throw new Error(
    `Compose hidden port mutation kept Docker-published host port${leakedPorts.length === 1 ? "" : "s"} on a visible logical/original port: ${leakedPorts.map(formatLeakedPort).join(", ")}. Attach would route to the host namespace, so the compose project was restored.`,
  );
}

function isLocalHostAddress(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "0.0.0.0" ||
    normalized === "::1" ||
    normalized === "::" ||
    normalized === "[::]" ||
    normalized === "::ffff:127.0.0.1"
  );
}

function composeHiddenPublishHostFromState(state: ComposePortMutationState): string {
  return normalizeHiddenPublishHost(state.hiddenPorts.find((port) => port.actualHostAddress.trim().length > 0)?.actualHostAddress);
}

function composeHiddenPublishPreservesPortsFromState(state: ComposePortMutationState): boolean {
  return state.hiddenPorts.length > 0 &&
    state.hiddenPorts.every((port) => port.actualHostPort === port.logicalPort);
}

function normalizeHiddenPublishHost(host: string | undefined): string {
  const normalized = host?.trim();
  return normalized === undefined || normalized.length === 0 ? "127.0.0.1" : normalized;
}

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatLeakedPort(port: ComposePublishedPort): string {
  return `${port.serviceName}:${port.logicalPort}->${port.actualHostAddress}:${port.actualHostPort}`;
}

function looksStatefulService(port: ComposePublishedPort): boolean {
  const protocolName = port.protocolName?.toLowerCase();
  const statefulProtocols = new Set([
    "postgresql",
    "postgres",
    "mysql",
    "mariadb",
    "redis",
    "amqp",
    "amqps",
    "rabbitmq",
    "rabbitmq-management",
    "mqtt",
    "mqtts",
    "kafka",
    "nats",
    "mongodb",
    "mongo",
    "grpc",
    "weaviate",
    "elasticsearch",
    "opensearch",
  ]);
  const statefulPorts = new Set([
    5432,
    3306,
    33060,
    6379,
    5671,
    5672,
    15672,
    1883,
    4222,
    8883,
    9092,
    27017,
    9200,
    9300,
    7000,
    8080,
    50051,
  ]);

  return (
    looksStatefulServiceName(port.serviceName) ||
    (protocolName !== undefined && statefulProtocols.has(protocolName)) ||
    statefulPorts.has(port.containerPort) ||
    statefulPorts.has(port.logicalPort)
  );
}

function looksStatefulServiceName(serviceName: string): boolean {
  return /\b(db|database|postgres|postgresql|mysql|mariadb|redis|amqp|rabbitmq|mqtt|kafka|nats|mongo|mongodb|weaviate|elastic|opensearch)\b/.test(
    serviceName.toLowerCase().replace(/[-_]+/g, " "),
  );
}

/**
 * Parses the small normalized Compose config surface needed for attach.
 *
 * Docker/Podman Compose has already expanded anchors, env interpolation, and
 * relative volume syntax before this JSON reaches us. Keeping this parser to
 * service mounts and top-level volume names avoids coupling Port Manager to the
 * full Compose YAML grammar.
 */
function parseComposeConfigServiceMounts(
  value: string,
  projectName: string,
  workingDirectory: string | undefined,
  serviceNames: readonly string[],
): ReadonlyMap<string, readonly ComposeServiceMount[]> {
  const root = parseJsonObject(value);
  const serviceConfigs = readRecordProperty(root, "services");
  if (serviceConfigs === undefined) {
    return new Map();
  }

  const volumeDefinitions = parseComposeConfigVolumeDefinitions(readRecordProperty(root, "volumes"));
  const serviceMounts = new Map<string, readonly ComposeServiceMount[]>();

  for (const serviceName of uniqueStrings(serviceNames)) {
    const serviceConfig = asComposeConfigService(serviceConfigs[serviceName]);
    const mounts = (serviceConfig?.volumes ?? [])
      .map((mount) => parseComposeConfigMount(serviceName, mount, projectName, workingDirectory, volumeDefinitions))
      .filter((mount): mount is ComposeServiceMount => mount !== undefined);
    if (mounts.length > 0) {
      serviceMounts.set(serviceName, mounts);
    }
  }

  return serviceMounts;
}

function parseComposeConfigMount(
  serviceName: string,
  mount: ComposeConfigMount,
  projectName: string,
  workingDirectory: string | undefined,
  volumeDefinitions: ReadonlyMap<string, ComposeConfigVolumeDefinition>,
): ComposeServiceMount | undefined {
  const target = normalizeOptionalString(mount.target);
  if (target === undefined) {
    return undefined;
  }

  const source = normalizeOptionalString(mount.source);
  const type = normalizeOptionalString(mount.type)?.toLowerCase() ?? inferComposeConfigMountType(source);
  const readOnly = mount.read_only === true || mount.readOnly === true;

  switch (type) {
    case "volume": {
      if (source === undefined) {
        return undefined;
      }
      const volumeName = resolveComposeConfigVolumeName(source, projectName, volumeDefinitions);
      return {
        type: "volume",
        sourceKey: buildVolumeSourceKey(volumeName),
        volumeName,
        originalVolumeName: volumeName,
        target,
        readOnly,
      };
    }
    case "bind": {
      if (source === undefined) {
        return undefined;
      }
      return {
        type: "bind",
        source: resolveComposeConfigBindSource(source, workingDirectory),
        target,
        readOnly,
      };
    }
    case "tmpfs":
      return {
        type: "tmpfs",
        target,
        readOnly,
      };
    default:
      throw new Error(`Compose service ${serviceName} uses unsupported config mount type ${type}.`);
  }
}

function parseComposeConfigVolumeDefinitions(
  value: Record<string, unknown> | undefined,
): ReadonlyMap<string, ComposeConfigVolumeDefinition> {
  const volumes = new Map<string, ComposeConfigVolumeDefinition>();
  if (value === undefined) {
    return volumes;
  }

  for (const [volumeKey, rawDefinition] of Object.entries(value)) {
    const definition = asComposeConfigVolumeDefinition(rawDefinition);
    if (definition !== undefined) {
      volumes.set(volumeKey, definition);
    }
  }

  return volumes;
}

function asComposeConfigService(value: unknown): ComposeConfigService | undefined {
  const record = asRecord(value);
  if (record === undefined) {
    return undefined;
  }

  const rawVolumes = record["volumes"];
  return {
    volumes: Array.isArray(rawVolumes)
      ? rawVolumes.map(asComposeConfigMount).filter((mount): mount is ComposeConfigMount => mount !== undefined)
      : [],
  };
}

function asComposeConfigMount(value: unknown): ComposeConfigMount | undefined {
  const record = asRecord(value);
  if (record === undefined) {
    return undefined;
  }

  const type = readStringProperty(record, "type");
  const source = readStringProperty(record, "source");
  const target = readStringProperty(record, "target");
  const readOnly = readBooleanProperty(record, "read_only");
  const readOnlyCamel = readBooleanProperty(record, "readOnly");

  return {
    ...(type !== undefined ? { type } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(readOnly !== undefined ? { read_only: readOnly } : {}),
    ...(readOnlyCamel !== undefined ? { readOnly: readOnlyCamel } : {}),
  };
}

function asComposeConfigVolumeDefinition(value: unknown): ComposeConfigVolumeDefinition | undefined {
  if (value === null || value === undefined) {
    return {};
  }

  const record = asRecord(value);
  if (record === undefined) {
    return {};
  }

  const name = readStringProperty(record, "name");
  const external = readComposeConfigVolumeExternal(record["external"]);
  return {
    ...(name !== undefined ? { name } : {}),
    ...(external !== undefined ? { external } : {}),
  };
}

function readComposeConfigVolumeExternal(value: unknown): ComposeConfigVolumeDefinition["external"] | undefined {
  if (typeof value === "boolean") {
    return value;
  }

  const record = asRecord(value);
  if (record === undefined) {
    return undefined;
  }

  const name = readStringProperty(record, "name");
  return name === undefined ? {} : { name };
}

function resolveComposeConfigVolumeName(
  source: string,
  projectName: string,
  volumeDefinitions: ReadonlyMap<string, ComposeConfigVolumeDefinition>,
): string {
  const definition = volumeDefinitions.get(source);
  const configuredName = normalizeOptionalString(definition?.name);
  if (configuredName !== undefined) {
    return configuredName;
  }

  if (definition?.external === true) {
    return source;
  }
  if (typeof definition?.external === "object") {
    const externalName = normalizeOptionalString(definition.external.name);
    return externalName ?? source;
  }

  return `${projectName}_${source}`;
}

function resolveComposeConfigBindSource(source: string, workingDirectory: string | undefined): string {
  return path.isAbsolute(source) ? source : path.resolve(workingDirectory ?? process.cwd(), source);
}

function inferComposeConfigMountType(source: string | undefined): string {
  if (source === undefined) {
    return "tmpfs";
  }

  return path.isAbsolute(source) || source.startsWith(".") ? "bind" : "volume";
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(value) as unknown) ?? {};
  } catch {
    return {};
  }
}

function readRecordProperty(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  return asRecord(record[key]);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readStringProperty(record: Record<string, unknown>, key: string): string | undefined {
  return normalizeOptionalString(record[key]);
}

function readBooleanProperty(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function normalizeOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseContainerInspectRows(value: string): readonly RuntimeContainerInspectRow[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is RuntimeContainerInspectRow => typeof item === "object" && item !== null)
      : [];
  } catch {
    return [];
  }
}

function findInspectServiceName(row: RuntimeContainerInspectRow): string | undefined {
  return readObjectLabel(row.Config?.Labels, "com.docker.compose.service", "io.podman.compose.service");
}

function findInspectedServiceContainer(
  row: RuntimeContainerInspectRow,
  containers: readonly ComposeServiceContainer[],
): ComposeServiceContainer | undefined {
  const inspectedId = (row.Id ?? row.ID)?.trim();
  if (inspectedId === undefined || inspectedId.length === 0) {
    return undefined;
  }

  return containers.find((container) => sameContainerId(container.id, inspectedId));
}

function parseContainerMounts(
  serviceName: string,
  mounts: readonly RuntimeContainerMount[],
  sourceContainerId?: string,
): readonly ComposeServiceMount[] {
  return mounts.map((mount) => parseContainerMount(serviceName, mount, sourceContainerId));
}

function parseContainerMount(
  serviceName: string,
  mount: RuntimeContainerMount,
  sourceContainerId: string | undefined,
): ComposeServiceMount {
  const type = assertNonEmptyString(mount.Type ?? "", `Mount type for ${serviceName}`);
  const target = assertNonEmptyString(mount.Destination ?? "", `Mount target for ${serviceName}`);
  const readOnly = mount.RW === false;

  switch (type) {
    case "volume": {
      const volumeName = assertNonEmptyString(mount.Name ?? "", `Volume name for ${serviceName}:${target}`);
      return {
        type: "volume",
        sourceKey: buildVolumeSourceKey(volumeName),
        volumeName,
        originalVolumeName: volumeName,
        target,
        readOnly,
        ...(sourceContainerId !== undefined ? { sourceContainerId } : {}),
      };
    }
    case "bind":
      return {
        type: "bind",
        source: assertNonEmptyString(mount.Source ?? "", `Bind source for ${serviceName}:${target}`),
        target,
        readOnly,
        ...(sourceContainerId !== undefined ? { sourceContainerId } : {}),
      };
    case "tmpfs":
      return {
        type: "tmpfs",
        target,
        readOnly,
      };
    default:
      throw new Error(`Compose service ${serviceName} uses unsupported mount type ${type}.`);
  }
}

function buildVolumeSourceKey(volumeName: string): string {
  return `pm_volume_${createHash("sha1").update(volumeName).digest("hex").slice(0, 12)}`;
}

function readObjectLabel(labels: Record<string, string> | undefined, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = labels?.[key];
    if (value !== undefined && value.length > 0) {
      return value;
    }
  }

  return undefined;
}

export function isValidComposeProjectName(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 120 && /^[a-z0-9][a-z0-9_-]*$/.test(trimmed);
}

function parseRequestedComposeProjectName(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0) {
    return undefined;
  }

  return requireComposeProjectName(value);
}

function requireComposeProjectName(value: string): string {
  const trimmed = value.trim();
  if (!isValidComposeProjectName(trimmed)) {
    throw new Error(
      "Compose project name must be 1-120 characters, use lowercase letters, digits, dashes, or underscores, and start with a letter or digit.",
    );
  }

  return trimmed;
}

function sanitizeComposeProjectSegment(value: string): string | undefined {
  const sanitized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/g, "");

  return sanitized.length === 0 ? undefined : sanitized;
}

function sanitizeContainerNameSegment(value: string): string | undefined {
  const sanitized = value
    .trim()
    .replace(/^\/+/, "")
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/[_.-]+$/g, "");

  return sanitized.length === 0 ? undefined : sanitized;
}

function trimProjectName(value: string, maxLength: number): string {
  return value.slice(0, maxLength).replace(/[-_]+$/g, "") || "network";
}

function trimContainerName(value: string, maxLength: number): string {
  return value.slice(0, maxLength).replace(/[_.-]+$/g, "") || "pm-container";
}

function isGeneratedOverridePath(normalizedFile: string | undefined, storageDirectory: string | undefined): boolean {
  if (normalizedFile === undefined || !path.basename(normalizedFile).endsWith(".ports.override.yaml")) {
    return false;
  }

  if (storageDirectory !== undefined && path.dirname(normalizedFile) === storageDirectory) {
    return true;
  }

  const normalizedSegments = normalizedFile.replace(/\\/g, "/").split("/");
  return normalizedSegments.includes("compose-overrides");
}

function quoteYamlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function readRuntimeContainerId(row: RuntimeContainerRow): string | undefined {
  const id = (row.ID ?? row.Id)?.trim();
  return id === undefined || id.length === 0 ? undefined : id;
}

function buildRuntimeContainerListArgs(
  runtime: "docker" | "podman",
  options: ComposeServiceContainerListOptions,
): readonly string[] {
  const args = ["container", "ls", ...(options.includeStopped === true ? ["--all"] : []), "--no-trunc"];
  if (options.composeProjectName !== undefined && options.composeProjectName.length > 0) {
    const labelName = runtime === "podman" ? "io.podman.compose.project" : "com.docker.compose.project";
    args.push("--filter", `label=${labelName}=${options.composeProjectName}`);
  }
  args.push("--format", "{{json .}}");
  return args;
}

function filterRuntimeRowsForComposeServices(
  rows: readonly RuntimeContainerRow[],
  composeServices: readonly string[] | undefined,
): readonly RuntimeContainerRow[] {
  const serviceSet = new Set(composeServices ?? []);
  if (serviceSet.size === 0) {
    return rows;
  }

  return rows.filter((row) => {
    const labels = parseRuntimeLabels(row.Labels);
    const composeService = readRuntimeLabel(labels, "com.docker.compose.service", "io.podman.compose.service");
    return composeService === undefined || serviceSet.has(composeService);
  });
}

function readRuntimeContainerName(row: RuntimeContainerRow): string | undefined {
  const name = normalizeContainerNameText(row.Names ?? row.Name ?? "");
  return name.length === 0 ? undefined : name;
}

function emptyRuntimeNameReservations(): RuntimeNameReservations {
  return {
    containerNames: new Set(),
    composeProjectNames: new Set(),
    containersByName: new Map(),
  };
}

function parseComposeServiceContainerRows(
  rows: readonly RuntimeContainerRow[],
  inspectedRows: readonly RuntimeContainerInspectRow[] = [],
): readonly (ComposeServiceContainer & { readonly composeProject: string })[] {
  return rows
    .map((row) => {
      const id = readRuntimeContainerId(row);
      const inspected = id === undefined ? undefined : findInspectedRuntimeContainer(inspectedRows, id);
      const name = readRuntimeContainerName(row) ?? normalizeContainerNameText(inspected?.Name ?? "");
      const labels = mergeRuntimeLabels(parseRuntimeLabels(row.Labels), inspected?.Config?.Labels);
      const composeProject = readRuntimeLabel(labels, "com.docker.compose.project", "io.podman.compose.project");
      const composeService = readRuntimeLabel(labels, "com.docker.compose.service", "io.podman.compose.service");
      if (id === undefined || name === undefined || composeProject === undefined || composeService === undefined) {
        return undefined;
      }

      return {
        id,
        name,
        composeProject,
        serviceName: composeService,
        hasPublishedPorts: (row.Ports ?? "").trim().length > 0,
        isRunning: isRunningStatus(row.Status),
        ...(row.Status !== undefined ? { status: row.Status } : {}),
      };
    })
    .filter((container): container is ComposeServiceContainer & { readonly composeProject: string } => container !== undefined);
}

function findInspectedRuntimeContainer(
  inspectedRows: readonly RuntimeContainerInspectRow[],
  containerId: string,
): RuntimeContainerInspectRow | undefined {
  return inspectedRows.find((row) => {
    const inspectedId = row.ID ?? row.Id;
    return inspectedId !== undefined && sameContainerId(inspectedId, containerId);
  });
}

function mergeRuntimeLabels(
  rowLabels: ReadonlyMap<string, string>,
  inspectedLabels: Record<string, string> | undefined,
): ReadonlyMap<string, string> {
  const labels = new Map(inspectedLabels === undefined ? [] : Object.entries(inspectedLabels));
  for (const [key, value] of rowLabels) {
    labels.set(key, value);
  }
  return labels;
}

function selectCurrentComposeServiceContainers(
  containers: readonly (ComposeServiceContainer & { readonly composeProject: string })[],
): readonly (ComposeServiceContainer & { readonly composeProject: string })[] {
  const hasPublishedContainerByService = new Set(
    containers
      .filter((container) => container.hasPublishedPorts)
      .map((container) => `${container.composeProject}:${container.serviceName}`),
  );

  return containers.filter(
    (container) =>
      container.hasPublishedPorts ||
      !hasPublishedContainerByService.has(`${container.composeProject}:${container.serviceName}`),
  );
}

function parseRuntimeLabels(value: string | undefined): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  let currentKey: string | undefined;

  for (const rawLabel of value?.split(",") ?? []) {
    const separatorIndex = rawLabel.indexOf("=");
    if (separatorIndex <= 0) {
      if (currentKey !== undefined) {
        labels.set(currentKey, `${labels.get(currentKey) ?? ""},${rawLabel}`);
      }
      continue;
    }

    currentKey = rawLabel.slice(0, separatorIndex);
    labels.set(currentKey, rawLabel.slice(separatorIndex + 1));
  }

  return labels;
}

function readRuntimeLabel(labels: ReadonlyMap<string, string>, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = labels.get(key);
    if (value !== undefined && value.trim().length > 0) {
      return value;
    }
  }

  return undefined;
}

function sameContainerId(left: string, right: string): boolean {
  return left === right || left.startsWith(right) || right.startsWith(left);
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function uniqueNumbers(values: readonly number[]): readonly number[] {
  return [...new Set(values.filter(isTcpPort))];
}

function isTcpPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65_535;
}

function appendUniqueComposeFile(composeFiles: readonly string[], overrideFile: string): readonly string[] {
  const overridePath = normalizeComparablePath(overrideFile);
  const existingFiles = composeFiles.filter((file) => normalizeComparablePath(file) !== overridePath);
  return [...existingFiles, overrideFile];
}

function normalizeComparablePath(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  return path.normalize(path.resolve(trimmed));
}

function assertNonEmptyString(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function fileIsReadable(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}
