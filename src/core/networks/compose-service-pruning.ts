import type {
  ComposeContainerMutationMapping,
  ComposePortMutationState,
  ComposePublishedPort,
} from "../../shared/types";

/**
 * Drops compose services that no longer exist in the user's compose files from
 * persisted attach state.
 *
 * Attach records the service list once. When a later commit deletes a service
 * from the compose file, the generated override would still mention it, and
 * Compose rejects the merged project ("service has neither an image nor a build
 * context"). Every compose command through the shell shim then fails, even for
 * services that still exist. Pruning keeps the persisted state aligned with the
 * compose files so the override can be regenerated from the surviving services.
 *
 * The caller decides which services still exist; this module only removes rows
 * owned by the others. Cloned Docker volumes are forgotten, never deleted: the
 * data stays in Docker so a restored service definition can be reattached by
 * hand.
 */

/** Prefix used by container-id alias rows that belong to a compose service. */
const COMPOSE_ALIAS_SERVICE_PREFIX = "__portmanager_alias__:";

export interface ComposeServicePruneResult {
  /** Mutation without rows for removed services; the input object when nothing was removed. */
  readonly mutation: ComposePortMutationState;
  /** Services removed from the mutation, in their persisted order. */
  readonly removedServices: readonly string[];
}

/**
 * Lists attached services that are absent from the surviving service set.
 * Services named only by ports are included because hidden-port sync re-adds
 * them to `services` on the next refresh.
 */
export function findRemovedComposeServices(
  mutation: ComposePortMutationState,
  existingServices: ReadonlySet<string>,
): readonly string[] {
  const attachedServices = uniqueStrings([
    ...mutation.services,
    ...mutation.hiddenPorts.map((port) => port.serviceName),
    ...mutation.originalPorts.map((port) => port.serviceName),
  ]);

  return attachedServices.filter((service) => !existingServices.has(service));
}

/**
 * Removes every persisted row owned by services outside `existingServices`.
 * Returns the same mutation object when no service was removed so callers can
 * detect "no change" by identity, as the registry update paths already do.
 */
export function pruneComposeMutationServices(
  mutation: ComposePortMutationState,
  existingServices: ReadonlySet<string>,
): ComposeServicePruneResult {
  const removedServices = findRemovedComposeServices(mutation, existingServices);
  if (removedServices.length === 0) {
    return { mutation, removedServices };
  }

  const removed = new Set(removedServices);
  const keepsService = (serviceName: string): boolean => !removed.has(serviceName);
  const clonedVolumes = mutation.clonedVolumes?.filter((volume) => keepsService(volume.serviceName));

  return {
    mutation: {
      ...mutation,
      services: mutation.services.filter(keepsService),
      originalPorts: pruneComposePublishedPorts(mutation.originalPorts, removed),
      hiddenPorts: pruneComposePublishedPorts(mutation.hiddenPorts, removed),
      ...(mutation.containerMappings !== undefined
        ? { containerMappings: mutation.containerMappings.filter((mapping) => keepsService(containerMappingService(mapping))) }
        : {}),
      ...(clonedVolumes !== undefined ? { clonedVolumes } : {}),
      ...(mutation.clonedVolumeNames !== undefined
        ? { clonedVolumeNames: pruneClonedVolumeNames(mutation, clonedVolumes ?? [], removed) }
        : {}),
    },
    removedServices,
  };
}

/** Removes attachment-level published ports for removed services. */
export function pruneComposePublishedPorts(
  ports: readonly ComposePublishedPort[],
  removedServices: ReadonlySet<string>,
): readonly ComposePublishedPort[] {
  return ports.filter((port) => !removedServices.has(port.serviceName));
}

/** Alias rows carry the service behind a prefix; plain rows name it directly. */
function containerMappingService(mapping: ComposeContainerMutationMapping): string {
  return mapping.serviceName.startsWith(COMPOSE_ALIAS_SERVICE_PREFIX)
    ? mapping.serviceName.slice(COMPOSE_ALIAS_SERVICE_PREFIX.length)
    : mapping.serviceName;
}

/**
 * Keeps a cloned volume name unless only removed services mounted it. Names
 * that no clonedVolumes row explains are kept: older state recorded names
 * without owners, and forgetting them is not needed to repair the override.
 */
function pruneClonedVolumeNames(
  mutation: ComposePortMutationState,
  keptVolumes: readonly { readonly targetVolumeName: string }[],
  removed: ReadonlySet<string>,
): readonly string[] {
  const keptNames = new Set(keptVolumes.map((volume) => volume.targetVolumeName));
  const removedOnlyNames = new Set(
    (mutation.clonedVolumes ?? [])
      .filter((volume) => removed.has(volume.serviceName) && !keptNames.has(volume.targetVolumeName))
      .map((volume) => volume.targetVolumeName),
  );

  return (mutation.clonedVolumeNames ?? []).filter((name) => !removedOnlyNames.has(name));
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}
