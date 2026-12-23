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

function provider(operation: string, value: unknown) {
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
    .mockResolvedValueOnce(Response.json(value));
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
  it("inspects by session ID without issuing a mutation", async () => {
    const { fetcher } = provider("session.get", session);
    expect(await run([...command, "inspect", sessionId])).toBe(0);
    const [url, options] = fetcher.mock.calls[1]!;
    expect(String(url)).toBe(
      "https://api.example/api/v1/sessions/" + sessionId,
    );
    expect(options.method).toBe("GET");
  });
  it("binds a persistent retention change to the observed revision", async () => {
    const { fetcher } = provider("session.retention", {
      ...session,
      retentionHours: null,
      expiresAt: null,
      requestId: key,
      policyRevision: 2,
    });
    expect(await run([...command, "retention", sessionId, ...policy])).toBe(0);
    const [url, options] = fetcher.mock.calls[1]!;
    expect(String(url)).toBe(
      "https://api.example/api/v1/sessions/" + sessionId + "/retention",
    );
    expect(JSON.parse(options.body)).toEqual({
      expectedRevision: 1,
      retentionHours: null,
    });
    expect(new Headers(options.headers).get("idempotency-key")).toBe(key);
  });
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
    expect(await run([...command, "retention", sessionId, ...policy])).not.toBe(
      0,
    );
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
