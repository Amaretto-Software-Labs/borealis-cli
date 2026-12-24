import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "./app.js";

const key = "e8a5c14c-57d4-4bf0-8307-aea8bd50272c";
const sessionId = "a535812b-3c64-4888-824c-928530ad9e21";
const command = ["--api=https://api.example", "--json", "session"];
const policy = [
  "--idempotency-key",
  key,
  "--body",
  JSON.stringify({ expectedRevision: 1, retentionHours: null }),
];
const spec = {
  name: "build",
  templateId: "standard",
  templateRevision: 2,
  architecture: "x86_64",
  cpuCores: 2,
  memoryMiB: 4096,
  diskGiB: 30,
  retentionHours: 168,
};
const session = {
  sessionId,
  status: "ready",
  policyRevision: 1,
  expiresAt: "2026-10-25T00:00:00Z",
  retentionHours: 168,
};

function provider(operation: string, value: unknown, status = 200) {
  vi.stubEnv("BOREALIS_ACCESS_TOKEN", "test-token");
  const stdout = vi
    .spyOn(process.stdout, "write")
    .mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ enabled: true, operations: [operation] }),
    );
  if (operation === "session.retention")
    fetcher.mockResolvedValueOnce(
      Response.json({ preflightToken: "approved" }),
    );
  fetcher.mockResolvedValueOnce(Response.json(value, { status }));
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

describe("Cloud compute sessions", () => {
  it("uses the supplied key to open a session and preserves the fresh result", async () => {
    const { fetcher, output } = provider("session.open", {
      ...session,
      status: "fresh",
      requestId: key,
    });
    expect(
      await run([
        ...command,
        "open",
        "--body",
        JSON.stringify(spec),
        "--idempotency-key",
        key,
      ]),
    ).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, options] = fetcher.mock.calls[1]!;
    expect(String(url)).toBe("https://api.example/api/v1/sessions");
    expect(new Headers(options.headers).get("idempotency-key")).toBe(key);
    expect(JSON.parse(options.body)).toEqual(spec);
    expect(JSON.parse(output())).toMatchObject({ sessionId, status: "fresh" });
  });
  const open = () =>
    run([
      ...command,
      "open",
      "--body",
      JSON.stringify(spec),
      "--idempotency-key",
      key,
    ]);
  const pending = { ...session, status: "preparing", requestId: key };
  const fresh = { ...pending, status: "fresh" };

  it("keeps the original request until the session is ready", async () => {
    const { fetcher, output } = provider("session.open", pending, 202);
    fetcher
      .mockResolvedValueOnce(Response.json(pending, { status: 202 }))
      .mockResolvedValueOnce(Response.json(fresh));
    expect(await open()).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(4);
    for (const [url, options] of fetcher.mock.calls.slice(1)) {
      expect(String(url)).toBe("https://api.example/api/v1/sessions");
      expect(options.method).toBe("POST");
      expect(new Headers(options.headers).get("idempotency-key")).toBe(key);
      expect(JSON.parse(options.body)).toEqual(spec);
    }
    expect(JSON.parse(output())).toEqual(fresh);
  });

  it.each([
    [202, { ...pending, requestId: sessionId }],
    [202, { ...pending, policyRevision: 0 }],
    [202, { ...pending, lastActivityAt: "2026-10-24T00:00:00Z" }],
    [202, fresh],
    [200, pending],
  ] as const)(
    "rejects an invalid session status or binding (%s) before continuing",
    async (status, value) => {
      const { fetcher } = provider("session.open", value, status);
      expect(await open()).not.toBe(0);
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );

  it("does not repeat a request after an ambiguous failure", async () => {
    const { fetcher } = provider("session.open", pending, 202);
    fetcher.mockRejectedValueOnce(new TypeError("disconnected"));
    expect(await open()).not.toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("rejects a changed session after a valid pending response", async () => {
    const { fetcher } = provider("session.open", pending, 202);
    fetcher.mockResolvedValueOnce(Response.json({ ...fresh, sessionId: key }));
    expect(await open()).not.toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each(["ready", "preparing"])(
    "inspects a %s session without issuing a mutation",
    async (status) => {
      const { fetcher } = provider("session.get", { ...session, status });
      expect(await run([...command, "inspect", sessionId])).toBe(0);
      const [url, options] = fetcher.mock.calls[1]!;
      expect(String(url)).toBe(
        "https://api.example/api/v1/sessions/" + sessionId,
      );
      expect(options.method).toBe("GET");
    },
  );
  it("requires consent before requesting a retention change", async () => {
    const { fetcher } = provider("session.retention", session);
    expect(await run([...command, "retention", sessionId, ...policy])).not.toBe(
      0,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([null, 24])(
    "binds retention of %s hours to the observed revision",
    async (hours) => {
      const { fetcher } = provider("session.retention", {
        ...session,
        retentionHours: hours,
        expiresAt: hours === null ? null : session.expiresAt,
        requestId: key,
        policyRevision: 2,
      });
      const body = { expectedRevision: 1, retentionHours: hours };
      expect(
        await run([
          ...command,
          "retention",
          sessionId,
          "--yes",
          "--idempotency-key",
          key,
          "--body",
          JSON.stringify(body),
        ]),
      ).toBe(0);
      expect(fetcher).toHaveBeenCalledTimes(3);
      const [preflight, approval] = fetcher.mock.calls[1]!;
      expect(String(preflight)).toBe("https://api.example/api/v1/preflights");
      expect(JSON.parse(approval.body)).toEqual({
        operationId: "session.retention",
        target: {
          sessionId,
          expectedRevision: "1",
          retentionHours: hours === null ? "persistent" : "24",
        },
      });
      const [url, options] = fetcher.mock.calls[2]!;
      expect(String(url)).toBe(
        "https://api.example/api/v1/sessions/" + sessionId + "/retention",
      );
      expect(JSON.parse(options.body)).toEqual(body);
      expect(new Headers(options.headers).get("x-borealis-preflight")).toBe(
        "approved",
      );
      expect(new Headers(options.headers).get("idempotency-key")).toBe(key);
    },
  );
  it.each([
    { sessionId: key },
    { requestId: sessionId },
    { status: "other" },
    { policyRevision: -1 },
    { policyRevision: 0 },
    { status: "expired" },
    { status: ["ready"] },
    { expiresAt: null },
    { expiresAt: "tomorrow" },
    { retentionHours: -1 },
  ])("rejects a mismatched receipt %j", async (override) => {
    provider("session.retention", { ...session, requestId: key, ...override });
    expect(
      await run([...command, "retention", sessionId, "--yes", ...policy]),
    ).not.toBe(0);
  });
  it.each([
    {},
    { retentionHours: 0 },
    { retentionHours: 1.5 },
    { retentionHours: 87601 },
    { retentionHours: null },
  ])("rejects an incomplete or invalid retention change %j", async (body) => {
    const { fetcher } = provider("session.retention", session);
    expect(
      await run([
        ...command,
        "retention",
        sessionId,
        "--yes",
        "--body",
        JSON.stringify(body),
        "--idempotency-key",
        key,
      ]),
    ).not.toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("requires a stable key before allocating", async () => {
    const { fetcher } = provider("session.open", session);
    expect(
      await run([...command, "open", "--body", JSON.stringify(spec)]),
    ).not.toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
