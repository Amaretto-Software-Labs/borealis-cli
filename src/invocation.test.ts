import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { operations, conditionalOperationIds } from "./catalog.js";
import { standaloneOperations } from "./standalone-catalog.js";
import {
  prepareRequest,
  readBoundedSecretStdin,
  targetFromPath,
} from "./invocation.js";

const operation = (id: string) =>
  operations.find((candidate) => candidate.operationId === id)!;

describe("request preparation", () => {
  it("binds every public operation to a concrete versioned route", async () => {
    for (const candidate of operations) {
      const identifiers = [...candidate.path.matchAll(/\{[^}]+\}/g)].map(
        (_, index) =>
          candidate.operationId === "logical_machine.checkpoint.pin" &&
          index === 2
            ? "e8a5c14c-57d4-4bf0-8307-aea8bd50272c"
            : `id-${index}`,
      );
      const args =
        candidate.operationId === "billing.auto_top_up.configure"
          ? ["--disable"]
          : identifiers;
      if (
        conditionalOperationIds.has(candidate.operationId) &&
        candidate.idempotency === "idempotency-key"
      )
        args.push("--idempotency-key", "e8a5c14c-57d4-4bf0-8307-aea8bd50272c");
      if (candidate.operationId.startsWith("session.")) {
        if (candidate.operationId !== "session.open")
          args[0] = "a535812b-3c64-4888-824c-928530ad9e21";
        if (candidate.method === "POST")
          args.push("--body", '{"expectedRevision":1,"retentionHours":24}');
      }
      if (candidate.operationId === "logical_machine.turn.complete")
        args.push(
          "--body",
          '{"captureBoundaryId":"e8a5c14c-57d4-4bf0-8307-aea8bd50272c","outputWatermark":0}',
        );
      if (
        candidate.method === "DELETE" &&
        /^(vnet|vnet_attachment|network_service)\./.test(candidate.operationId)
      )
        args.push("--expected-generation", "1");
      if (candidate.operationId === "managed_service.stop") {
        args[1] = "e8a5c14c-57d4-4bf0-8307-aea8bd50272c";
      }
      if (candidate.operationId === "logical_machine.stop.retained") {
        args[0] = "a535812b-3c64-4888-824c-928530ad9e21";
        args.push("--expected-version", "42");
      }
      const request = await prepareRequest(candidate, args);
      expect(request.path).toMatch(/^\/api\/v1\//);
      expect(request.path).not.toContain("{");
    }
  });
  it("binds path identifiers, paging, and organization-safe query fields", async () => {
    const request = await prepareRequest(operation("host.list"), [
      "--pool",
      "pool-1",
      "--page",
      "2",
      "--page-size",
      "25",
    ]);
    expect(request.path).toBe("/api/v1/host-pools/pool-1/hosts");
    expect(request.query.toString()).toBe("page=2&pageSize=25");
  });

  it("generates and preserves idempotency keys for keyed creates", async () => {
    const generated = await prepareRequest(operation("sandbox.create"), [
      "--body",
      '{"name":"demo"}',
    ]);
    expect(generated.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    const explicit = await prepareRequest(operation("sandbox.create"), [
      "--idempotency-key",
      "018f4c28-dc05-7e91-9f8e-11e421bb8a91",
    ]);
    expect(explicit.idempotencyKey).toBe(
      "018f4c28-dc05-7e91-9f8e-11e421bb8a91",
    );
    expect(explicit.body).toEqual(undefined);
  });

  it("preserves every character after the first inline option separator", async () => {
    const request = await prepareRequest(
      operation("service_principal.create"),
      [
        '--body={"name":"automation=a"}',
        "--set=description=managed=externally",
        "--output=/tmp/credential=name",
      ],
    );

    expect(request.body).toEqual({
      name: "automation=a",
      description: "managed=externally",
    });
    expect(request.output).toBe("/tmp/credential=name");
  });

  it("prepares inline wait timeouts as validated typed metadata", async () => {
    const request = await prepareRequest(operation("snapshot.create"), [
      "sandbox-a",
      "--wait",
      "--timeout=123",
    ]);
    expect(request.waitTimeoutSeconds).toBe(123);
    await expect(
      prepareRequest(operation("snapshot.create"), [
        "sandbox-a",
        "--wait",
        "--timeout=21601",
      ]),
    ).rejects.toThrow("integer from 1 to 21600");
  });

  it("allows the complete local image build window and preserves explicit and Cloud waits", async () => {
    const observe = standaloneOperations.find(
      ({ command }) => command === "operation wait",
    )!;
    const build = operation("runtime_image_build.create");
    const create = operation("sandbox.create");
    for (const [operation, args, expectedTimeout] of [
      [build, ["--context", ".", "--dockerfile", "Dockerfile", "--wait"], 7350],
      [create, ["--image", "ubuntu:24.04", "--wait"], 9150],
      [create, ["--body", '{"image":"ubuntu:24.04"}', "--wait"], 9150],
      [observe, ["existing-operation"], 9150],
    ] as const) {
      expect(
        (await prepareRequest(operation, args, undefined, true))
          .waitTimeoutSeconds,
      ).toBe(expectedTimeout);
      expect(
        (
          await prepareRequest(
            operation,
            [...args, "--timeout", "120"],
            undefined,
            true,
          )
        ).waitTimeoutSeconds,
      ).toBe(120);
      expect((await prepareRequest(operation, args)).waitTimeoutSeconds).toBe(
        900,
      );
    }
    expect(
      (
        await prepareRequest(
          create,
          ["--runtime-template", "base", "--template-revision", "1", "--wait"],
          undefined,
          true,
        )
      ).waitTimeoutSeconds,
    ).toBe(900);
    const exec = await prepareRequest(
      operation("sandbox.exec.start"),
      ["sandbox", "--command", "echo", "--timeout", "15"],
      undefined,
      true,
    );
    expect(exec.waitTimeoutSeconds).toBeUndefined();
    expect(exec.body).toEqual({ command: "echo", timeoutSeconds: 15 });
  });

  it("derives preflight targets only from route identifiers", async () => {
    const request = await prepareRequest(operation("host.evict"), [
      "pool-a",
      "host-b",
      "--reason",
      "maintenance",
    ]);
    expect(targetFromPath(operation("host.evict"), request.path)).toEqual({
      poolId: "pool-a",
      hostId: "host-b",
    });
    expect(request.body).toEqual({ reason: "maintenance" });
  });

  it("preserves registry secret sources in the public request body", async () => {
    process.env.BOREALIS_REGISTRY_SECRET = "registry-secret";
    try {
      const request = await prepareRequest(operation("registry.create"), [
        "--name",
        "registry",
        "--host",
        "ghcr.io",
        "--username",
        "robot",
      ]);
      expect(request.body).toMatchObject({
        displayName: "registry",
        registryHost: "ghcr.io",
        username: "robot",
        secret: "registry-secret",
      });
    } finally {
      delete process.env.BOREALIS_REGISTRY_SECRET;
    }
  });

  it("bounds registry secrets read from stdin to 64 KiB", async () => {
    await expect(
      readBoundedSecretStdin(Readable.from([Buffer.alloc(65_537, "x")])),
    ).rejects.toThrow("exceeds 64 KiB");
    await expect(
      readBoundedSecretStdin(Readable.from([Buffer.alloc(65_536, "x")])),
    ).resolves.toHaveLength(65_536);
  });

  it("stops waiting for a registry secret when the caller cancels", async () => {
    const stream = new Readable({ read() {} });
    const controller = new AbortController();
    const reading = readBoundedSecretStdin(stream, controller.signal);
    controller.abort(new DOMException("cancelled", "AbortError"));

    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
    expect(stream.listenerCount("data")).toBe(0);
    expect(stream.listenerCount("end")).toBe(0);
  });

  it("does not overwrite explicit template contract bodies", async () => {
    const body = {
      displayName: "Node",
      defaults: { name: "node", image: "node:22", idleTimeoutMinutes: 30 },
    };
    const request = await prepareRequest(operation("template.create"), [
      "--body",
      JSON.stringify(body),
    ]);
    expect(request.body).toEqual(body);
  });

  it("shapes template fields supplied through --set into the API contract", async () => {
    const request = await prepareRequest(operation("template.create"), [
      "--set",
      "displayName=Node",
      "--set",
      "image=node:22",
    ]);
    expect(request.body).toEqual({
      displayName: "Node",
      defaults: {
        name: "Node",
        image: "node:22",
        idleTimeoutMinutes: 60,
      },
    });
  });

  it("preserves string input and maps operation-specific request fields", async () => {
    const stdin = await prepareRequest(operation("interactive.stdin"), [
      "session-id",
      "--data",
      '{"literal":true}',
      "--newline",
    ]);
    expect(stdin.body).toEqual({
      data: '{"literal":true}',
      addNewLine: true,
    });

    const principal = await prepareRequest(
      operation("service_principal.create"),
      ["--name", "automation", "--scope", "read", "--scope", "write"],
    );
    expect(principal.body).toEqual({
      name: "automation",
      scopes: ["read", "write"],
    });
  });

  it("preserves legacy explicit route aliases without consuming another identifier", async () => {
    const host = await prepareRequest(operation("host.get"), [
      "host-a",
      "--pool",
      "pool-a",
    ]);
    expect(host.path).toBe("/api/v1/host-pools/pool-a/hosts/host-a");

    const snapshot = await prepareRequest(operation("snapshot.operation.get"), [
      "request-a",
      "--sandbox",
      "sandbox-a",
    ]);
    expect(snapshot.path).toBe(
      "/api/v1/sandboxes/sandbox-a/snapshot-operations/request-a",
    );
  });

  it("maps snapshot request IDs and billing requests to their public contracts", async () => {
    const snapshot = await prepareRequest(operation("snapshot.create"), [
      "--sandbox",
      "sandbox-a",
      "--request-id",
      "request-a",
    ]);
    expect(snapshot.idempotencyKey).toBe("request-a");
    expect(snapshot.body).toBeUndefined();

    const autoTopUp = await prepareRequest(
      operation("billing.auto_top_up.configure"),
      ["--enable", "--threshold", "100", "--target", "1000"],
    );
    expect(autoTopUp.body).toEqual({
      enabled: true,
      thresholdMicrocredits: 100,
      targetMicrocredits: 1000,
    });
    await expect(
      prepareRequest(operation("billing.auto_top_up.configure"), ["--enable"]),
    ).rejects.toThrow("requires a non-negative --threshold");

    const topUp = await prepareRequest(operation("billing.top_up.create"), [
      "--microcredits",
      "1000",
      "--success-url",
      "https://example.com/success",
      "--cancel-url",
      "https://example.com/cancel",
      "--idempotency-key",
      "request-a",
    ]);
    expect(topUp.idempotencyKey).toBe("request-a");
    expect(topUp.body).toMatchObject({
      microcredits: 1000,
      idempotencyKey: "request-a",
    });
  });

  it("maps sandbox compatibility options without compatibility commands", async () => {
    const create = await prepareRequest(operation("sandbox.create"), [
      "--name",
      "demo",
      "--image",
      "node:22",
      "--port",
      "8080:80",
      "--no-start",
    ]);
    expect(create.body).toMatchObject({
      name: "demo",
      image: "node:22",
      exposedPorts: [
        {
          containerPort: 80,
          hostPort: 8080,
          protocol: "tcp",
          expose: true,
        },
      ],
      startImmediately: false,
    });

    const workspace = await prepareRequest(
      operation("sandbox.workspace.import"),
      ["sandbox-a", "workspace.tar", "--keep"],
    );
    expect(workspace.body).toMatchObject({ clearWorkspace: false });
  });

  it("leaves the runtime default to the API when none is selected", async () => {
    const create = await prepareRequest(operation("sandbox.create"), [
      "--name",
      "default-runtime",
    ]);

    expect(create.body).toEqual({ name: "default-runtime" });
  });

  it.each([
    { extra: ["--image", "node:22"], message: "--image cannot be combined" },
    { extra: ["--cpu", "2"], message: "Use --vcpu and --memory-mib" },
    { extra: ["--memory", "4"], message: "Use --vcpu and --memory-mib" },
    { extra: ["--architecture", "arm64"], message: "--architecture must be" },
  ])(
    "rejects incompatible MicroVM options $extra",
    async ({ extra, message }) => {
      await expect(
        prepareRequest(operation("sandbox.create"), [
          "--name",
          "isolated",
          "--runtime",
          "microvm",
          "--runtime-template",
          "ubuntu-24.04",
          "--template-revision",
          "3",
          "--architecture",
          "aarch64",
          ...extra,
        ]),
      ).rejects.toThrow(message);
    },
  );

  it("maps an ARM64 MicroVM create request without a Docker image", async () => {
    const create = await prepareRequest(operation("sandbox.create"), [
      "--name",
      "isolated",
      "--runtime",
      "microvm",
      "--runtime-template",
      "ubuntu-24.04",
      "--template-revision",
      "3",
      "--architecture",
      "aarch64",
      "--vcpu",
      "2",
      "--memory-mib",
      "4096",
      "--root-disk",
      "20",
    ]);

    expect(create.body).toMatchObject({
      name: "isolated",
      runtime: {
        kind: "microvm",
        templateId: "ubuntu-24.04",
        templateRevision: 3,
        architecture: "aarch64",
        resources: { vcpu: 2, memoryMiB: 4096, rootDiskGiB: 20 },
      },
    });
    expect(create.body).not.toHaveProperty("image");
  });

  it("preserves structured runtime contracts supplied through --set", async () => {
    const containerRuntime = { kind: "container" };
    const container = await prepareRequest(operation("sandbox.create"), [
      "--name",
      "container",
      "--image",
      "node:22",
      "--set",
      `runtime=${JSON.stringify(containerRuntime)}`,
    ]);
    expect(container.body).toEqual({
      name: "container",
      image: "node:22",
      runtime: containerRuntime,
    });

    const microVmRuntime = {
      kind: "microvm",
      templateId: "ubuntu-24.04",
      templateRevision: 3,
      architecture: "aarch64",
      resources: { vcpu: 2, memoryMiB: 4096, rootDiskGiB: 20 },
    };
    const microVm = await prepareRequest(operation("sandbox.create"), [
      "--name",
      "isolated",
      "--set",
      `runtime=${JSON.stringify(microVmRuntime)}`,
    ]);
    expect(microVm.body).toEqual({
      name: "isolated",
      runtime: microVmRuntime,
    });
  });
});
