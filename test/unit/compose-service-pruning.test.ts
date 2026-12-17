import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

import {
  findRemovedComposeServices,
  pruneComposeMutationServices,
} from "../../src/core/networks/compose-service-pruning";
import { ComposePublishMutator } from "../../src/platform/network/compose-publish-mutator";
import type { ComposePortMutationState } from "../../src/shared/types";

/*
 * A service deleted from the compose files after attach must not stay in the
 * persisted state or the generated override: Compose rejects the merged project
 * ("service has neither an image nor a build context") and every shimmed compose
 * command fails, even for the services that still exist.
 */

function cloneMutation(overrides: Partial<ComposePortMutationState> = {}): ComposePortMutationState {
  return {
    mode: "clone",
    runtime: "docker",
    originalProjectName: "workspace",
    attachedProjectName: "workspace-net",
    composeFiles: ["/repo/docker/development.yaml"],
    services: ["db", "langgraph_server"],
    overrideFile: "/storage/workspace-net.ports.override.yaml",
    originalPorts: [
      { serviceName: "db", logicalPort: 5432, actualHostAddress: "127.0.0.1", actualHostPort: 5432, containerPort: 5432, protocol: "tcp" },
      { serviceName: "langgraph_server", logicalPort: 8123, actualHostAddress: "127.0.0.1", actualHostPort: 8123, containerPort: 8000, protocol: "tcp" },
    ],
    hiddenPorts: [
      { serviceName: "db", logicalPort: 5432, actualHostAddress: "127.9.9.9", actualHostPort: 15432, containerPort: 5432, protocol: "tcp" },
      { serviceName: "langgraph_server", logicalPort: 8123, actualHostAddress: "127.9.9.9", actualHostPort: 18123, containerPort: 8000, protocol: "tcp" },
    ],
    containerMappings: [
      { serviceName: "db", originalContainerId: "a", originalContainerName: "captain_db", attachedContainerId: "b", attachedContainerName: "captain_db-net" },
      { serviceName: "langgraph_server", originalContainerId: "c", originalContainerName: "captain_lg", attachedContainerId: "d", attachedContainerName: "captain_lg-net" },
      { serviceName: "__portmanager_alias__:langgraph_server", originalContainerId: "c", originalContainerName: "c", attachedContainerId: "d", attachedContainerName: "captain_lg-net" },
      { serviceName: "__portmanager_alias__:db", originalContainerId: "a", originalContainerName: "a", attachedContainerId: "b", attachedContainerName: "captain_db-net" },
    ],
    clonedVolumes: [
      { serviceName: "db", sourceKind: "volume", sourceName: "anon-db", targetVolumeName: "pm-db-data", containerPath: "/var/lib/postgresql/data", readOnly: false },
      { serviceName: "langgraph_server", sourceKind: "bind", sourceName: "/repo/services/langgraph_server", targetVolumeName: "pm-lg-app", containerPath: "/app", readOnly: false },
      { serviceName: "langgraph_server", sourceKind: "volume", sourceName: "shared-cache", targetVolumeName: "pm-shared-cache", containerPath: "/cache", readOnly: false },
      { serviceName: "db", sourceKind: "volume", sourceName: "shared-cache", targetVolumeName: "pm-shared-cache", containerPath: "/cache", readOnly: false },
    ],
    clonedVolumeNames: ["pm-db-data", "pm-lg-app", "pm-shared-cache", "pm-legacy-unowned"],
    ...overrides,
  };
}

test("returns the same mutation object when every service still exists", () => {
  const mutation = cloneMutation();
  const result = pruneComposeMutationServices(mutation, new Set(["db", "langgraph_server", "redis"]));

  assert.equal(result.mutation, mutation);
  assert.deepEqual(result.removedServices, []);
});

test("removes every row owned by a deleted service and keeps shared volumes", () => {
  const result = pruneComposeMutationServices(cloneMutation(), new Set(["db"]));

  assert.deepEqual(result.removedServices, ["langgraph_server"]);
  assert.deepEqual(result.mutation.services, ["db"]);
  assert.deepEqual(result.mutation.originalPorts.map((port) => port.serviceName), ["db"]);
  assert.deepEqual(result.mutation.hiddenPorts.map((port) => port.serviceName), ["db"]);
  assert.deepEqual(
    result.mutation.containerMappings?.map((mapping) => mapping.serviceName),
    ["db", "__portmanager_alias__:db"],
  );
  assert.deepEqual(result.mutation.clonedVolumes?.map((volume) => volume.targetVolumeName), ["pm-db-data", "pm-shared-cache"]);
  // A volume still mounted by a surviving service and an owner-less legacy name are both kept.
  assert.deepEqual(result.mutation.clonedVolumeNames, ["pm-db-data", "pm-shared-cache", "pm-legacy-unowned"]);
});

test("treats services named only by ports as attached so hidden-port sync cannot re-add them", () => {
  const mutation = cloneMutation({ services: ["db"] });

  assert.deepEqual(findRemovedComposeServices(mutation, new Set(["db"])), ["langgraph_server"]);
  assert.deepEqual(
    pruneComposeMutationServices(mutation, new Set(["db"])).mutation.hiddenPorts.map((port) => port.serviceName),
    ["db"],
  );
});

function createWorkspace(context: test.TestContext, composeText: string): { readonly tempDir: string; readonly composeFile: string } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "portmanager-compose-prune-"));
  context.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const composeFile = path.join(tempDir, "compose.yaml");
  fs.writeFileSync(composeFile, composeText, "utf8");
  return { tempDir, composeFile };
}

function createMutator(
  tempDir: string,
  configServices: readonly string[],
  calls: Array<readonly string[]>,
): ComposePublishMutator {
  return new ComposePublishMutator({
    storageDirectory: tempDir,
    runCommand: async (_executable, args) => {
      calls.push(args);
      if (args[0] === "compose" && args.includes("config") && args.includes("--services")) {
        return { stdout: configServices.map((service) => `${service}\n`).join(""), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
  });
}

const DB_ONLY_COMPOSE = ["services:", "  db:", "    image: postgres:16", "    container_name: captain_db", ""].join("\n");

test("refresh pruning reads only the compose files when nothing was removed", async (context) => {
  const { tempDir, composeFile } = createWorkspace(
    context,
    ["services:", "  db:", "    image: postgres:16", "  langgraph_server:", "    image: langgraph", ""].join("\n"),
  );
  const calls: Array<readonly string[]> = [];
  const mutation = cloneMutation({ composeFiles: [composeFile], workingDirectory: tempDir });

  const result = await createMutator(tempDir, ["db", "langgraph_server"], calls).pruneRemovedComposeServices(mutation);

  assert.equal(result.mutation, mutation);
  assert.deepEqual(calls, []);
});

test("refresh pruning removes a service deleted from the compose file", async (context) => {
  const { tempDir, composeFile } = createWorkspace(context, DB_ONLY_COMPOSE);
  const calls: Array<readonly string[]> = [];
  const mutation = cloneMutation({ composeFiles: [composeFile], workingDirectory: tempDir });

  const result = await createMutator(tempDir, ["db"], calls).pruneRemovedComposeServices(mutation);

  assert.deepEqual(result.removedServices, ["langgraph_server"]);
  assert.deepEqual(result.mutation.services, ["db"]);
  assert.equal(calls.filter((args) => args.includes("config")).length, 1);
});

test("refresh pruning keeps profile services that compose config does not list", async (context) => {
  const { tempDir, composeFile } = createWorkspace(
    context,
    ["services:", "  db:", "    image: postgres:16", "  langgraph_server:", "    image: langgraph", "    profiles: [agents]", ""].join("\n"),
  );
  const mutation = cloneMutation({ composeFiles: [composeFile], workingDirectory: tempDir });

  const result = await createMutator(tempDir, ["db"], []).pruneRemovedComposeServices(mutation);

  assert.equal(result.mutation, mutation);
});

test("refresh pruning keeps a service that compose config still reports", async (context) => {
  const { tempDir, composeFile } = createWorkspace(context, DB_ONLY_COMPOSE);
  const mutation = cloneMutation({ composeFiles: [composeFile], workingDirectory: tempDir });

  const result = await createMutator(tempDir, ["db", "langgraph_server"], []).pruneRemovedComposeServices(mutation);

  assert.equal(result.mutation, mutation);
});

test("refresh pruning keeps every service when the compose files cannot be fully read", async (context) => {
  const included = createWorkspace(context, ["include:", "  - other.yaml", ...DB_ONLY_COMPOSE.split("\n")].join("\n"));
  const flow = createWorkspace(context, "services: { db: { image: postgres } }\n");
  const calls: Array<readonly string[]> = [];

  for (const [tempDir, composeFiles] of [
    [included.tempDir, [included.composeFile]],
    [flow.tempDir, [flow.composeFile]],
    [included.tempDir, [path.join(included.tempDir, "missing.yaml")]],
  ] as const) {
    const mutation = cloneMutation({ composeFiles, workingDirectory: tempDir });
    const result = await createMutator(tempDir, ["db"], calls).pruneRemovedComposeServices(mutation);
    assert.equal(result.mutation, mutation);
  }
  assert.deepEqual(calls, []);
});

test("forced override restore leaves out a service deleted from the compose file", async (context) => {
  const { tempDir, composeFile } = createWorkspace(context, DB_ONLY_COMPOSE);
  const overrideFile = path.join(tempDir, "workspace-net.ports.override.yaml");
  fs.writeFileSync(overrideFile, "services:\n  'langgraph_server':\n    ports: !override []\n", "utf8");
  const mutation = cloneMutation({ composeFiles: [composeFile], workingDirectory: tempDir, overrideFile });

  await createMutator(tempDir, ["db"], []).restoreHiddenPortsOverride(mutation, { force: true });

  const overrideText = fs.readFileSync(overrideFile, "utf8");
  assert.match(overrideText, /'db':/);
  assert.doesNotMatch(overrideText, /langgraph/);
  assert.doesNotMatch(overrideText, /pm-lg-app/);
});

test("refresh reconcile prunes before restoring and forces the rewrite when services were removed", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../../../src/extension/network-service.ts"), "utf8");
  const start = source.indexOf("private async reconcileComposeOverrideFileForAttachment");
  const body = source.slice(start, source.indexOf("private async reconcileMutationlessComposeOverrideFile", start));

  assert.equal(
    body.indexOf("pruneRemovedComposeServices(mutation)") < body.indexOf("restoreHiddenPortsOverride(currentMutation"),
    true,
  );
  assert.equal(body.includes("force: options.force === true || removedServices.size > 0"), true);
  assert.equal(body.includes("pruneComposePublishedPorts(attachment.ports, removedServices)"), true);
});
