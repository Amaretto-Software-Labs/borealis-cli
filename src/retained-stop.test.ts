import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "./app.js";
import { resolvePublicOperation } from "./public-commands.js";
import { prepareRequest } from "./invocation.js";

const vm = "a535812b-3c64-4888-824c-928530ad9e21";
const requestId = "e8a5c14c-57d4-4bf0-8307-aea8bd50272c";
const command = ["--api=https://api.example", "--json", "vm"];
const stop = [
  ...command,
  "stop-retained",
  vm,
  "--expected-version",
  "42",
  "--idempotency-key",
  requestId,
];
const receipt = {
  operationId: "12345678-1234-d4a0-2224-123456789abc",
  sandboxId: vm,
  requestId,
  kind: "stop_retained",
  state: "Committed",
};

function provider(operation: string, result: unknown) {
  vi.stubEnv("BOREALIS_ACCESS_TOKEN", "test-token");
  const stdout = vi
    .spyOn(process.stdout, "write")
    .mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ enabled: true, operations: [operation] }),
    )
    .mockResolvedValueOnce(Response.json(result));
  vi.stubGlobal("fetch", fetcher);
  return {
    fetcher,
    output: () => stdout.mock.calls.map(([line]) => String(line)).join(""),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Cloud VM stop after hibernation", () => {
  it("shows the logical version to use for Stop", async () => {
    const { fetcher, output } = provider("logical_machine.get", {
      sandboxId: vm,
      version: 42,
      executionState: "LocalDiskSuspended",
    });
    expect(await run([...command, "runtime", "status", vm])).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(output())).toMatchObject({ version: 42 });
  });

  it("binds the request key and observed version to the retained route", async () => {
    const { fetcher, output } = provider(
      "logical_machine.stop.retained",
      receipt,
    );
    expect(await run(stop)).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, options] = fetcher.mock.calls[1]!;
    expect(String(url)).toBe(
      `https://api.example/api/v1/sandboxes/${vm}/runtime/stop-retained`,
    );
    expect(options.method).toBe("POST");
    expect(new Headers(options.headers).get("idempotency-key")).toBe(requestId);
    expect(JSON.parse(options.body)).toEqual({ expectedVersion: 42 });
    expect(JSON.parse(output())).toMatchObject(receipt);
  });

  it.each(["0", "-1", "1.5", "1.0000000000000001", "0x2a", "9007199254740992"])(
    "rejects unsafe version %s",
    async (version) => {
      const op = resolvePublicOperation(["vm", "stop-retained"])!.operation;
      await expect(
        prepareRequest(
          op,
          [vm, "--expected-version", version, "--idempotency-key", requestId],
          undefined,
          false,
          true,
        ),
      ).rejects.toThrow("expected-version");
    },
  );

  it("requires a caller-selected key and version even for public commands", async () => {
    const op = resolvePublicOperation(["vm", "stop-retained"])!.operation;
    await expect(
      prepareRequest(
        op,
        [vm, "--expected-version", "42"],
        undefined,
        false,
        true,
      ),
    ).rejects.toThrow("explicit UUID");
    await expect(
      prepareRequest(
        op,
        [vm, "--idempotency-key", requestId],
        undefined,
        false,
        true,
      ),
    ).rejects.toThrow("expected-version");
  });

  it("refuses an older API without sending an administrative stop", async () => {
    const { fetcher } = provider("logical_machine.stop", receipt);
    expect(await run(stop)).not.toBe(0);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([
    { sandboxId: requestId },
    { requestId: vm },
    { operationId: "" },
    { kind: "logical_state" },
    { state: "InProgress" },
    { failureCode: "not_retained" },
  ])(
    "returns an ambiguous outcome without redispatch for %j",
    async (mismatch) => {
      const { fetcher, output } = provider("logical_machine.stop.retained", {
        ...receipt,
        ...mismatch,
      });
      expect(await run(stop)).not.toBe(0);
      expect(JSON.parse(output())).toMatchObject({
        error: "ambiguous_outcome",
        idempotencyKey: requestId,
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );
});
