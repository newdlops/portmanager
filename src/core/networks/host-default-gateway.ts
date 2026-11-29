import type { HostDefaultNetworkSelection, HostPortExposure, LogicalNetwork } from "../../shared/types";

/**
 * Decides which logical network, if any, answers localhost clients that carry
 * no network identity: browsers, GUI tools, and shells attached to no network.
 *
 * Such a client dials the same `127.0.0.1:<port>` as every network's own
 * clients, so the connection itself never says which network it means. Earlier
 * versions guessed per port (the owner window's network, then the first live
 * backend, then registry order). One client then saw several networks at once,
 * and the answer changed whenever a container started or another window took
 * over the router. The target is now one explicit network for every port, or
 * none; the data plane still lives in the extension and platform layers.
 */

/** Setting value that keeps host localhost closed even when only one network exists. */
export const HOST_DEFAULT_NETWORK_NONE = "none";

/**
 * Resolves the configured host default network against the networks that exist.
 *
 * The setting holds a network id (written by the selection command) or a
 * network name (typed by hand). A value that matches no network is ignored
 * rather than guessed at. With no usable value, a lone network is the default
 * because nothing else could be meant; two or more networks need a choice.
 */
export function resolveHostDefaultNetwork(
  networks: readonly Pick<LogicalNetwork, "id" | "name">[],
  configuredNetwork: string | undefined,
): HostDefaultNetworkSelection | undefined {
  const configured = configuredNetwork?.trim() ?? "";

  if (configured.length > 0) {
    const byId = networks.find((network) => network.id === configured);
    if (byId !== undefined) {
      return { networkId: byId.id, source: "selected" };
    }

    if (configured.toLowerCase() === HOST_DEFAULT_NETWORK_NONE) {
      return undefined;
    }

    // A name shared by several networks does not identify one of them.
    const byName = networks.filter((network) => network.name === configured);
    if (byName.length === 1) {
      return { networkId: byName[0]!.id, source: "selected" };
    }
  }

  return networks.length === 1 ? { networkId: networks[0]!.id, source: "sole-network" } : undefined;
}

/**
 * Selects the host default network's endpoint for one logical port.
 *
 * Returns undefined when no host default network exists or it does not serve
 * the port, so the caller refuses the connection instead of borrowing another
 * network's service. Candidates that would proxy back into the same host
 * localhost port are never eligible.
 */
export function selectHostDefaultGatewayExposure(
  exposures: readonly HostPortExposure[],
  hostDefaultNetworkId: string | undefined,
): HostPortExposure | undefined {
  if (hostDefaultNetworkId === undefined) {
    return undefined;
  }

  return exposures
    .filter((exposure) => exposure.networkId === hostDefaultNetworkId && !isSelfLoopingLocalhostTarget(exposure))
    .sort(
      (left, right) =>
        compareString(left.targetAddress, right.targetAddress) ||
        left.targetPort - right.targetPort ||
        compareString(left.id, right.id),
    )[0];
}

function isSelfLoopingLocalhostTarget(exposure: HostPortExposure): boolean {
  return exposure.targetPort === exposure.hostPort && isHostLocalAddress(exposure.targetAddress);
}

function isHostLocalAddress(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.*)]$/, "$1");
  return (
    normalized.length === 0 ||
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "0.0.0.0" ||
    normalized === "::"
  );
}

function compareString(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
