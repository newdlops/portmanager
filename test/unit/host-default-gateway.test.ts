import assert from "node:assert/strict";
import test from "node:test";

import {
  HOST_DEFAULT_NETWORK_NONE,
  resolveHostDefaultNetwork,
  selectHostDefaultGatewayExposure,
} from "../../src/core/networks/host-default-gateway";
import type { HostPortExposure, LogicalNetwork } from "../../src/shared/types";

test("the selected network is the host default by id or by unique name", () => {
  const two = networks(["production1", "production2"]);

  assert.deepEqual(resolveHostDefaultNetwork(two, "production2"), { networkId: "production2", source: "selected" });
  assert.deepEqual(
    resolveHostDefaultNetwork([{ id: "network-1", name: "alpha" }, { id: "network-2", name: "beta" }], "beta"),
    { networkId: "network-2", source: "selected" },
  );
  assert.deepEqual(
    resolveHostDefaultNetwork([{ id: "network-1", name: "alpha" }, { id: "network-2", name: "beta" }], "  network-1 "),
    { networkId: "network-1", source: "selected" },
  );
});

test("several networks with no usable selection have no host default", () => {
  const two = networks(["production1", "production2"]);

  assert.equal(resolveHostDefaultNetwork(two, undefined), undefined);
  assert.equal(resolveHostDefaultNetwork(two, ""), undefined);
  assert.equal(resolveHostDefaultNetwork(two, "removed-network"), undefined, "a stale value is ignored, not guessed at");
  assert.equal(
    resolveHostDefaultNetwork([{ id: "network-1", name: "same" }, { id: "network-2", name: "same" }], "same"),
    undefined,
    "a name shared by two networks identifies neither",
  );
});

test("a lone network is the host default unless the user closed host localhost", () => {
  const one = networks(["only"]);

  assert.deepEqual(resolveHostDefaultNetwork(one, undefined), { networkId: "only", source: "sole-network" });
  assert.deepEqual(resolveHostDefaultNetwork(one, "removed-network"), { networkId: "only", source: "sole-network" });
  assert.equal(resolveHostDefaultNetwork(one, HOST_DEFAULT_NETWORK_NONE), undefined);
  assert.equal(resolveHostDefaultNetwork(one, "None"), undefined);
  assert.equal(resolveHostDefaultNetwork([], undefined), undefined);
  // A network whose id is literally "none" is still selectable: ids win over the sentinel.
  assert.deepEqual(resolveHostDefaultNetwork([{ id: "none", name: "n" }, { id: "x", name: "y" }], "none"), {
    networkId: "none",
    source: "selected",
  });
});

test("only the host default network's endpoint answers a duplicated localhost port", () => {
  const exposures = [
    exposure({ id: "production1", networkId: "production1", targetAddress: "127.81.154.127" }),
    exposure({ id: "production2", networkId: "production2", targetAddress: "127.83.116.219" }),
  ];

  assert.equal(selectHostDefaultGatewayExposure(exposures, "production2")?.networkId, "production2");
  assert.equal(selectHostDefaultGatewayExposure([...exposures].reverse(), "production1")?.networkId, "production1");
});

test("no host default network means no target, whatever backends are live", () => {
  const exposures = [
    exposure({ id: "production1", networkId: "production1", targetAddress: "127.81.154.127" }),
    exposure({ id: "production2", networkId: "production2", targetAddress: "127.83.116.219" }),
  ];

  assert.equal(selectHostDefaultGatewayExposure(exposures, undefined), undefined);
  assert.equal(selectHostDefaultGatewayExposure([exposures[0]!], undefined), undefined, "a single candidate is still a guess");
});

test("a port the host default network does not serve stays closed", () => {
  const exposures = [exposure({ id: "production1", networkId: "production1", targetAddress: "127.81.154.127" })];

  assert.equal(selectHostDefaultGatewayExposure(exposures, "production2"), undefined);
  assert.equal(selectHostDefaultGatewayExposure([], "production2"), undefined);
});

test("the choice among one network's endpoints does not depend on input order", () => {
  const first = exposure({ id: "b", networkId: "net", targetAddress: "127.90.10.20", targetPort: 15432 });
  const second = exposure({ id: "a", networkId: "net", targetAddress: "127.90.10.20", targetPort: 15432 });

  assert.equal(selectHostDefaultGatewayExposure([first, second], "net")?.id, "a");
  assert.equal(selectHostDefaultGatewayExposure([second, first], "net")?.id, "a");
});

test("host default gateway refuses targets that would loop back to the same localhost port", () => {
  const exposures = [
    exposure({ id: "loop", networkId: "net", targetAddress: "localhost", targetPort: 15432 }),
    exposure({ id: "safe", networkId: "net", targetAddress: "127.90.10.20", targetPort: 15432 }),
  ];

  assert.equal(selectHostDefaultGatewayExposure(exposures, "net")?.id, "safe");
  assert.equal(
    selectHostDefaultGatewayExposure(
      [exposure({ id: "loop", networkId: "net", targetAddress: "127.0.0.1", targetPort: 15432 })],
      "net",
    ),
    undefined,
  );
});

function exposure(overrides: Partial<HostPortExposure>): HostPortExposure {
  return {
    id: "exposure",
    networkId: "network",
    hostAddress: "127.0.0.1",
    hostPort: 15432,
    targetAddress: "127.80.10.20",
    targetPort: 15432,
    protocol: "tcp",
    status: "active",
    createdAt: "host-gateway",
    ...overrides,
  };
}

function networks(ids: readonly string[]): readonly LogicalNetwork[] {
  return ids.map((id) => ({
    id,
    name: id,
    status: "running",
    runtimeKind: "nativeHelper",
    createdAt: "2026-07-01T00:00:00.000Z",
  }));
}
