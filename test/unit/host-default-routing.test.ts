import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import {
  HOST_DEFAULT_NETWORK_NONE,
  resolveHostDefaultNetwork,
  selectHostDefaultGatewayExposure,
} from "../../src/core/networks/host-default-gateway";
import { selectNonNetworkOwnerRoute } from "../../src/core/networks/logical-route-selection";
import { browserLoopbackAddressForNetwork, GLOBAL_LOGICAL_NETWORK_ID } from "../../src/core/networks/loopback-address";
import { browserNetworkProxyEndpointId } from "../../src/platform/ports/browser-network-proxy";

/*
 * Runs the real router resolution methods for a client with no network
 * identity. The fixture mirrors the machine where the problem was measured:
 * several networks publish the same database port, and before this policy
 * `localhost:15432` reached whichever network happened to have a live backend
 * first while `localhost:3000` reached a different one.
 */

interface Target { readonly host: string; readonly port: number }
interface Runner {
  resolveNonNetworkClientTarget(logicalPort: number, clientCwd: string | undefined): Promise<Target>;
}

const PRODUCTM = { id: "network-productm", name: "productm", loopback: "127.99.78.199" };
const PAYROLLP = { id: "network-payrollp", name: "payrollp", loopback: "127.96.137.83" };
const RTCC = { id: "network-rtcc", name: "rtcc", loopback: "127.103.218.122" };

function compose(network: { id: string; loopback: string }, ports: readonly number[]) {
  return {
    id: `compose-${network.id}`,
    networkId: network.id,
    projectName: network.id,
    composeFiles: [],
    status: "attached",
    attachedAt: "now",
    ports: ports.map((port) => ({
      serviceName: "service", logicalPort: port, actualHostAddress: network.loopback, actualHostPort: port,
      containerPort: port, protocol: "tcp",
    })),
  };
}

function fixture(options: {
  readonly networks?: readonly { id: string; name: string; loopback: string }[];
  readonly configured?: string;
  readonly globalNetworkMode?: boolean;
  readonly globalListenerPorts?: readonly number[];
  readonly routes?: readonly Record<string, unknown>[];
} = {}) {
  const networks = options.networks ?? [PRODUCTM, PAYROLLP, RTCC];
  const notices: string[] = [];
  const file = path.resolve(__dirname, "../../../src/extension/network-service.ts");
  const source = fs.readFileSync(file, "utf8");
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true);
  const service = ast.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "PortManagerNetworkService");
  assert.ok(service);
  const members = [
    "hostDefaultNetworkNoticeShown", "resolveNonNetworkClientTarget", "resolveHostDefaultGatewayClientTarget",
    "getHostDefaultNetwork", "noteUnselectedHostDefaultRefusal", "findNonNetworkOwnerRoute", "isFixedProtocolPort",
  ].map((name) => {
    const member = service.members.find((node) => node.name?.getText(ast) === name);
    assert.ok(member, name);
    return member.getText(ast);
  });
  const helpers = [
    "collectHostGatewayExposures", "dedupeHostGatewayExposures", "isLiveListenRoute", "isListenRoute", "isTcpPort",
    "hostGatewayExposureId", "isRoutableComposeAttachment",
  ].map((name) => {
    const helper = ast.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.ok(helper, name);
    return helper.getText(ast);
  });
  const Service = vm.runInNewContext(ts.transpileModule(`class Runner { ${members.join("\n")} }\n${helpers.join("\n")}\nRunner;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    HOST_DEFAULT_NETWORK_NONE, GLOBAL_LOGICAL_NETWORK_ID,
    resolveHostDefaultNetwork, selectHostDefaultGatewayExposure, selectNonNetworkOwnerRoute,
    browserLoopbackAddressForNetwork, browserNetworkProxyEndpointId,
    readPortManagerSettings: () => ({ globalNetwork: true, fixedProtocolPorts: [5672, 6379] }),
    usesLoopbackAddressOnlyRouting: () => options.globalNetworkMode ?? true,
    readHostDefaultNetworkSetting: () => options.configured,
    devLogEnabled: () => false, devLog: () => undefined,
    vscode: {
      window: { showInformationMessage: (message: string) => { notices.push(message); return Promise.resolve(undefined); } },
      commands: { executeCommand: () => Promise.resolve(undefined) },
    },
  }) as new () => Runner;

  const runner = Object.assign(new Service(), {
    registry: {
      getSnapshot: () => ({
        networks: networks.map(({ id, name }) => ({ id, name, status: "running", runtimeKind: "nativeHelper", createdAt: "now" })),
        composeAttachments: [
          // Registry order matches the measured machine: productm first, though its stack is stopped.
          compose(PRODUCTM, [3000, 9002, 15432]),
          compose(PAYROLLP, [3000, 9001, 15432]),
          compose(RTCC, [3000, 15432]),
        ].filter((attachment) => networks.some((network) => network.id === attachment.networkId)),
      }),
    },
    processService: { getSnapshot: () => ({ routes: options.routes ?? [], listeners: [] }) },
    resolveGlobalSamePortClientTarget: async (port: number) =>
      (options.globalListenerPorts ?? []).includes(port) ? { host: "127.1.0.1", port } : undefined,
    waitForBackendReachable: async () => undefined,
    collectGeneratedComposeHostGatewayExposures: () => [],
  });

  return { runner, notices };
}

test("several networks and no selection: an identity-less localhost dial is refused, not guessed", async () => {
  const { runner, notices } = fixture();

  // Before: payrollp answered 15432 (first live backend) and rtcc answered 3000.
  await assert.rejects(runner.resolveNonNetworkClientTarget(15432, undefined), /refusing/);
  await assert.rejects(runner.resolveNonNetworkClientTarget(3000, undefined), /refusing/);
  await assert.rejects(runner.resolveNonNetworkClientTarget(9002, undefined), /refusing/);

  assert.equal(notices.length, 1, "the refusal is explained once, not on every connection");
  assert.match(notices[0]!, /localhost:15432/);
  assert.match(notices[0]!, /3 networks serve this port/);
});

test("the selected network answers every port it serves, and only those", async () => {
  const { runner, notices } = fixture({ configured: RTCC.id });

  assert.deepEqual({ ...(await runner.resolveNonNetworkClientTarget(15432, undefined)) }, { host: RTCC.loopback, port: 15432 });
  assert.deepEqual({ ...(await runner.resolveNonNetworkClientTarget(3000, undefined)) }, { host: RTCC.loopback, port: 3000 });
  // payrollp alone publishes 9001; the host default network does not, so it stays closed.
  await assert.rejects(runner.resolveNonNetworkClientTarget(9001, undefined), /refusing/);
  assert.deepEqual(notices, [], "a selected network needs no prompt");

  const byName = fixture({ configured: "payrollp" });
  assert.deepEqual({ ...(await byName.runner.resolveNonNetworkClientTarget(15432, undefined)) }, { host: PAYROLLP.loopback, port: 15432 });
});

test("a host-global listener wins over the host default network", async () => {
  const { runner } = fixture({ configured: RTCC.id, globalListenerPorts: [3000] });

  assert.deepEqual({ ...(await runner.resolveNonNetworkClientTarget(3000, undefined)) }, { host: "127.1.0.1", port: 3000 });
  assert.deepEqual({ ...(await runner.resolveNonNetworkClientTarget(15432, undefined)) }, { host: RTCC.loopback, port: 15432 });
});

test("a lone network is the host default without a selection, unless host localhost is closed", async () => {
  const sole = fixture({ networks: [PAYROLLP] });
  assert.deepEqual({ ...(await sole.runner.resolveNonNetworkClientTarget(15432, undefined)) }, { host: PAYROLLP.loopback, port: 15432 });

  const closed = fixture({ networks: [PAYROLLP], configured: "none" });
  await assert.rejects(closed.runner.resolveNonNetworkClientTarget(15432, undefined), /refusing/);
  assert.deepEqual(closed.notices, []);

  const closedAmongSeveral = fixture({ configured: "none" });
  await assert.rejects(closedAmongSeveral.runner.resolveNonNetworkClientTarget(15432, undefined), /refusing/);
  assert.deepEqual(closedAmongSeveral.notices, [], "an explicit choice to stay closed is not nagged about");
});

test("hook-tracked routes are eligible only on fixed-protocol ports, as before", async () => {
  const routes = [
    { networkId: RTCC.id, logicalPort: 6379, actualPort: 6379, host: RTCC.loopback, status: "running", routeDirection: "listen" },
    { networkId: RTCC.id, logicalPort: 8002, actualPort: 8002, host: RTCC.loopback, status: "running", routeDirection: "listen" },
    { networkId: PAYROLLP.id, logicalPort: 6379, actualPort: 6379, host: PAYROLLP.loopback, status: "running", routeDirection: "listen" },
  ];
  const { runner } = fixture({ configured: RTCC.id, routes });

  assert.deepEqual({ ...(await runner.resolveNonNetworkClientTarget(6379, undefined)) }, { host: RTCC.loopback, port: 6379 });
  await assert.rejects(runner.resolveNonNetworkClientTarget(8002, undefined), /refusing/);

  const unselected = fixture({ routes });
  await assert.rejects(unselected.runner.resolveNonNetworkClientTarget(6379, undefined), /refusing/);
  assert.match(unselected.notices[0]!, /2 networks serve this port/);
});

test("a legacy network-less owner still answers, and that is not reported as a refusal", async () => {
  const routes = [{ logicalPort: 15432, actualPort: 51000, host: "127.0.0.1", status: "running", routeDirection: "listen" }];
  const { runner, notices } = fixture({ routes });

  assert.deepEqual({ ...(await runner.resolveNonNetworkClientTarget(15432, undefined)) }, { host: "127.0.0.1", port: 51000 });
  assert.deepEqual(notices, []);
});

test("outside global-network mode the host default network is never consulted", async () => {
  const { runner, notices } = fixture({ configured: RTCC.id, globalNetworkMode: false });

  await assert.rejects(runner.resolveNonNetworkClientTarget(15432, undefined), /refusing/);
  assert.deepEqual(notices, []);
});
