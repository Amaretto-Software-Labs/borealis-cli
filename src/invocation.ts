import { randomUUID } from "node:crypto";
import { isGuid } from "./guid.js";
import type { Readable } from "node:stream";
import {
  runtimeLifecycleMappings,
  conditionalOperationIds,
} from "./catalog.js";
import type { Operation } from "./types.js";
import { readOwnerOnlySecretFile } from "./secret-file.js";

const valueOptions = new Set([
  "--account",
  "--arg",
  "--architecture",
  "--api",
  "--app",
  "--attachment",
  "--body",
  "--cancel-url",
  "--checkpoint-policy",
  "--client-id",
  "--cols",
  "--command",
  "--context",
  "--dockerfile",
  "--archive",
  "--container-port",
  "--cpu",
  "--cursor",
  "--data",
  "--display-name",
  "--entitlement",
  "--expected-generation",
  "--expected-version",
  "--env",
  "--external-id",
  "--host",
  "--host-id",
  "--identity",
  "--id",
  "--idempotency-key",
  "--idle-timeout",
  "--image",
  "--kind",
  "--label",
  "--limit",
  "--local-port",
  "--login-hint",
  "--memory",
  "--memory-mib",
  "--microcredits",
  "--name",
  "--namespace",
  "--network",
  "--organization",
  "--output",
  "--page",
  "--page-size",
  "--placement",
  "--plan",
  "--pool",
  "--port",
  "--price",
  "--prepared-image",
  "--profile",
  "--protocol",
  "--reason",
  "--redirect-port",
  "--repository",
  "--root-disk",
  "--root-disk-gib",
  "--region",
  "--registry",
  "--request-id",
  "--role",
  "--routing-domain",
  "--runtime",
  "--runtime-template",
  "--rows",
  "--sandbox",
  "--sandbox-name",
  "--scope",
  "--search",
  "--secret",
  "--secret-file",
  "--set",
  "--slots",
  "--slug",
  "--status",
  "--stripe-price",
  "--subject-id",
  "--subject-type",
  "--success-url",
  "--tail",
  "--target",
  "--template-revision",
  "--revision",
  "--threshold",
  "--timeout",
  "--token",
  "--token-file",
  "--type",
  "--username",
  "--vcpu",
  "--window-minutes",
  "--workdir",
  "--working-directory",
]);
const globalOptions = new Set([
  "--api",
  "--app",
  "--identity",
  "--organization",
  "--profile",
  "--token",
  "--token-file",
]);
const repeated = new Set([
  "arg",
  "entitlement",
  "env",
  "port",
  "repository",
  "role",
  "scope",
]);
const numericOptions = new Set([
  "expectedGeneration",
  "expectedVersion",
  "cols",
  "containerPort",
  "cpu",
  "idleTimeout",
  "limit",
  "localPort",
  "memory",
  "memoryMib",
  "microcredits",
  "page",
  "pageSize",
  "rows",
  "slots",
  "tail",
  "target",
  "templateRevision",
  "threshold",
  "timeout",
  "vcpu",
  "rootDisk",
  "rootDiskGib",
  "revision",
  "windowMinutes",
]);
const booleanOptionKeys = new Set([
  "clearWorkspace",
  "clearDefaultDns",
  "default",
  "disable",
  "enable",
  "enableNestedContainers",
  "forward",
  "inactive",
  "keep",
  "newline",
  "noAutoProvision",
  "noStart",
  "secretStdin",
]);

export interface PreparedRequest {
  path: string;
  query: URLSearchParams;
  body?: unknown;
  idempotencyKey?: string;
  output?: string;
  waitTimeoutSeconds?: number;
  forwardPort?: number;
}

export function optionValue(
  args: readonly string[],
  option: string,
): string | undefined {
  let result: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const current = args[index]!;
    let value: string | undefined;
    if (current === option) value = args[++index];
    else if (current.startsWith(`${option}=`))
      value = current.slice(option.length + 1);
    else continue;
    if (!value) throw new Error(`Missing value for ${option}.`);
    if (result !== undefined)
      throw new Error(`${option} may only be specified once.`);
    result = value;
  }
  return result;
}

function camelCase(option: string): string {
  return option
    .replace(/^--/, "")
    .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function coerce(value: string): unknown {
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  try {
    if (value.startsWith("{") || value.startsWith("["))
      return JSON.parse(value);
  } catch {
    // Leave non-JSON values as strings.
  }
  return value;
}

function assign(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (repeated.has(key)) {
    const values = (target[key] as unknown[] | undefined) ?? [];
    values.push(value);
    target[key] = values;
  } else {
    target[key] = value;
  }
}

function isTemplateConvenienceKey(operation: Operation, key: string): boolean {
  return (
    operation.operationId.startsWith("template.") &&
    [
      "displayName",
      "name",
      "sandboxName",
      "image",
      "command",
      "idleTimeout",
    ].includes(key)
  );
}

function parsePortBinding(value: unknown): Record<string, unknown> {
  const text = String(value).trim();
  const slash = text.lastIndexOf("/");
  const protocol = (slash >= 0 ? text.slice(slash + 1) : "tcp").toLowerCase();
  const endpoint = slash >= 0 ? text.slice(0, slash) : text;
  if (protocol !== "tcp" && protocol !== "udp")
    throw new Error("--port protocol must be tcp or udp.");
  const pieces = endpoint.split(":");
  if (pieces.length < 1 || pieces.length > 2)
    throw new Error(
      "--port values must use <container-port> or <host-port>:<container-port> format.",
    );
  const ports = pieces.map(Number);
  if (
    ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65_535)
  )
    throw new Error("--port values must be between 1 and 65535.");
  return {
    containerPort: ports.at(-1)!,
    protocol,
    expose: true,
    ...(ports.length === 2 ? { hostPort: ports[0] } : {}),
  };
}

export async function prepareRequest(
  operation: Operation,
  args: readonly string[],
  signal?: AbortSignal,
  standalone = false,
  publicCommand = false,
): Promise<PreparedRequest> {
  const values: Record<string, unknown> = {};
  const positional: string[] = [];
  let body: Record<string, unknown> | undefined;
  let output: string | undefined;
  let wait = false;
  let templateConvenience = false;
  for (let index = 0; index < args.length; index++) {
    const current = args[index]!;
    if (!current.startsWith("--")) {
      positional.push(current);
      continue;
    }
    const inlineSeparator = current.indexOf("=");
    const option =
      inlineSeparator >= 0 ? current.slice(0, inlineSeparator) : current;
    const inline =
      inlineSeparator >= 0 ? current.slice(inlineSeparator + 1) : undefined;
    const needsValue = inline !== undefined || valueOptions.has(option!);
    const raw = inline ?? (needsValue ? args[++index] : "true");
    if (raw === undefined) throw new Error(`Missing value for ${option}.`);
    if (globalOptions.has(option!)) continue;
    const key = camelCase(option!);
    if (key === "body") {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error(`${option} must be a JSON object.`);
      body = { ...(body ?? {}), ...(parsed as Record<string, unknown>) };
    } else if (key === "set") {
      const separator = raw.indexOf("=");
      if (separator < 1) throw new Error("--set requires key=value.");
      const field = raw.slice(0, separator);
      if (isTemplateConvenienceKey(operation, field))
        templateConvenience = true;
      assign(values, field, coerce(raw.slice(separator + 1)));
    } else if (key === "output") {
      output = raw;
    } else if (key === "wait") {
      wait = raw === "true";
    } else if (!["yes", "json", "wait", "includeSecret"].includes(key)) {
      if (isTemplateConvenienceKey(operation, key)) templateConvenience = true;
      if (key === "expectedVersion" && !/^\d+$/.test(raw))
        throw new Error("--expected-version requires a positive integer.");
      const value = numericOptions.has(key)
        ? Number(raw)
        : booleanOptionKeys.has(key)
          ? raw === "true"
          : raw;
      if (numericOptions.has(key) && !Number.isFinite(value))
        throw new Error(`${option} requires a number.`);
      assign(values, key, value);
    }
  }

  let position = 0;
  const targets: Record<string, string> = {};
  const path = operation.path.replace(/\{([^}]+)\}/g, (_, key: string) => {
    const alias =
      key === "sandboxId"
        ? values.sandbox
        : key === "poolId"
          ? values.pool
          : undefined;
    const explicit = values[key] ?? alias;
    const value = explicit ?? positional[position++];
    if (typeof value !== "string" || !value)
      throw new Error(`${operation.command} requires ${key}.`);
    delete values[key];
    if (key === "sandboxId") delete values.sandbox;
    if (key === "poolId") delete values.pool;
    targets[key] = value;
    return encodeURIComponent(value);
  });
  if (
    operation.operationId === "sandbox.workspace.export" &&
    positional[position]
  ) {
    output = positional[position];
    position++;
  }
  if (
    operation.operationId === "sandbox.workspace.import" &&
    positional[position]
  ) {
    values.archivePath = positional[position];
    position++;
  }
  if (positional.length > position) {
    throw new Error(
      `${operation.command} received unexpected positional argument '${positional[position]}'.`,
    );
  }

  if (
    operation.operationId === "registry.create" ||
    operation.operationId === "registry.update"
  ) {
    const direct =
      typeof values.secret === "string" ? values.secret : undefined;
    const environment = process.env.BOREALIS_REGISTRY_SECRET;
    const file =
      typeof values.secretFile === "string"
        ? await readOwnerOnlySecretFile(values.secretFile)
        : undefined;
    const sources = [direct, environment, file, values.secretStdin].filter(
      Boolean,
    );
    if (sources.length > 1)
      throw new Error("Specify only one registry secret source.");
    if (direct)
      process.stderr.write(
        "Warning: --secret may expose credentials in shell history; prefer BOREALIS_REGISTRY_SECRET, --secret-file, or --secret-stdin.\n",
      );
    let secret = direct ?? environment ?? file?.trim();
    if (values.secretStdin) {
      secret = await readBoundedSecretStdin(process.stdin, signal);
    }
    delete values.secret;
    delete values.secretFile;
    delete values.secretStdin;
    if (secret) values.secret = secret;
  }

  const remap = (from: string, to: string): void => {
    if (values[from] !== undefined && values[to] === undefined)
      values[to] = values[from];
    if (from !== to) delete values[from];
  };
  if (
    ["sandbox.create", "runtime_image_template.stage"].includes(
      operation.operationId,
    )
  )
    remap("rootDiskGib", "rootDisk");
  if (
    operation.operationId === "runtime_image_template.stage" &&
    [values.vcpu, values.memoryMib, values.rootDisk].some(
      (value) => value !== undefined,
    )
  ) {
    if (body?.resources !== undefined || values.resources !== undefined)
      throw new Error(
        "Specify VM shape flags or an explicit resources object.",
      );
    values.resources = {
      vcpu: values.vcpu ?? 1,
      memoryMiB: values.memoryMib ?? 2048,
      rootDiskGiB: values.rootDisk ?? 20,
    };
    delete values.vcpu;
    delete values.memoryMib;
    delete values.rootDisk;
  }
  if (operation.operationId === "runtime_image_build.create") {
    if (
      values.registry !== undefined &&
      (typeof values.registry !== "string" || !isGuid(values.registry))
    )
      throw new Error("--registry requires a registry connection UUID.");
    remap("registry", "registryConnectionId");
  }
  if (operation.operationId.startsWith("registry.")) {
    remap("name", "displayName");
    remap("host", "registryHost");
    remap("type", "registryType");
    remap("repository", "allowedRepositories");
    remap("default", "isDefault");
  }
  if (operation.operationId.startsWith("template.") && templateConvenience) {
    const displayName = values.displayName ?? values.name;
    if (operation.method !== "GET" && operation.method !== "DELETE") {
      values.displayName = displayName;
      values.defaults = {
        name: values.sandboxName ?? displayName,
        image: values.image,
        ...(values.command !== undefined ? { command: values.command } : {}),
        idleTimeoutMinutes: values.idleTimeout ?? 60,
      };
      for (const key of [
        "name",
        "sandboxName",
        "image",
        "command",
        "idleTimeout",
      ])
        delete values[key];
    }
  }
  if (operation.operationId.startsWith("host_pool.")) {
    remap("name", "displayName");
    remap("placement", "defaultPlacementPolicy");
    if (
      operation.operationId === "host_pool.create" &&
      values.slug === undefined &&
      typeof values.displayName === "string"
    ) {
      values.slug = values.displayName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    }
  }
  if (operation.operationId === "host_enrollment.create") {
    remap("name", "agentName");
    remap("slots", "capacitySlots");
  }
  if (
    ["sandbox.create", "logical_machine.allocate"].includes(
      operation.operationId,
    )
  ) {
    if (publicCommand && operation.operationId === "sandbox.create") {
      remap("preparedImage", "runtimeTemplate");
      remap("revision", "templateRevision");
      if (!standalone) requireCloudPreparedImage(values, body);
    }
    remap("arg", "args");
    remap("workdir", "workingDirectory");
    remap("idleTimeout", "idleTimeoutMinutes");
    if (values.noStart === true) values.startImmediately = false;
    delete values.noStart;
    if (Array.isArray(values.env)) {
      values.environment = Object.fromEntries(
        values.env.map((entry) => {
          const text = String(entry);
          const separator = text.indexOf("=");
          if (separator < 1) throw new Error("--env requires NAME=value.");
          return [text.slice(0, separator), text.slice(separator + 1)];
        }),
      );
      delete values.env;
    }
    if (Array.isArray(values.port)) {
      values.exposedPorts = values.port.map(parsePortBinding);
      delete values.port;
    }
    const runtimeKind =
      typeof values.runtime === "string" ? values.runtime : undefined;
    if (
      runtimeKind !== undefined &&
      runtimeKind !== "container" &&
      runtimeKind !== "microvm"
    ) {
      throw new Error("--runtime must be container or microvm.");
    }
    if (
      !standalone &&
      (values.checkpointPolicy !== undefined ||
        values.enableNestedContainers !== undefined)
    )
      throw new Error(
        "These sandbox create flags require a direct supervisor profile.",
      );
    if (standalone && operation.operationId === "sandbox.create") {
      prepareStandaloneSandbox(values, body);
    } else if (runtimeKind === "microvm") {
      if (values.image !== undefined) {
        throw new Error(
          "--image cannot be combined with --runtime microvm; use --runtime-template.",
        );
      }
      if (
        !values.runtimeTemplate ||
        !values.templateRevision ||
        !values.architecture
      ) {
        throw new Error(
          publicCommand
            ? "Cloud VM creation requires --prepared-image, --revision, and --architecture. Run 'borealis image list'."
            : "MicroVM creation requires --runtime-template, --template-revision, and --architecture.",
        );
      }
      if (
        values.architecture !== "x86_64" &&
        values.architecture !== "aarch64"
      ) {
        throw new Error("--architecture must be x86_64 or aarch64.");
      }
      values.runtime = {
        kind: "microvm",
        templateId: values.runtimeTemplate,
        templateRevision: Number(values.templateRevision),
        architecture: values.architecture,
        resources: {
          vcpu: Number(values.vcpu ?? 1),
          memoryMiB: Number(values.memoryMib ?? 2048),
          rootDiskGiB: Number(values.rootDisk ?? 20),
        },
      };
      for (const key of [
        "runtimeTemplate",
        "templateRevision",
        "architecture",
        "vcpu",
        "memoryMib",
        "rootDisk",
      ])
        delete values[key];
      if (values.cpu !== undefined || values.memory !== undefined) {
        throw new Error("Use --vcpu and --memory-mib with --runtime microvm.");
      }
    } else if (runtimeKind === "container") {
      values.runtime = { kind: "container" };
    }
    if (
      runtimeKind !== "microvm" &&
      (values.cpu !== undefined || values.memory !== undefined)
    ) {
      values.resourceProfile = {
        cpuCores: values.cpu ?? 1,
        memoryGb: values.memory ?? 2,
      };
      delete values.cpu;
      delete values.memory;
    }
  }
  let forwardPort: number | undefined;
  if (
    operation.operationId === "sandbox.port.register" &&
    (values.forward === true || values.localPort !== undefined)
  ) {
    if (!standalone || values.forward !== true)
      throw new Error(
        "--local-port requires --forward with an SSH supervisor profile.",
      );
    const port = values.localPort ?? 0;
    if (!Number.isInteger(port) || Number(port) < 0 || Number(port) > 65_535)
      throw new Error("--local-port must be an integer from 0 to 65535.");
    forwardPort = Number(port);
    delete values.forward;
    delete values.localPort;
  }
  const waitsForOperation = operation.command === "operation wait";
  const image = values.image ?? body?.image;
  const createsFromImage =
    operation.operationId === "sandbox.create" &&
    typeof image === "string" &&
    image.length > 0;
  let defaultWaitSeconds = 900;
  // Leave time to observe the terminal receipt after each standalone deadline.
  if (standalone && (waitsForOperation || createsFromImage))
    defaultWaitSeconds = 9150;
  else if (
    standalone &&
    ["runtime_image_build.create", "runtime_image_build.get"].includes(
      operation.operationId,
    )
  )
    defaultWaitSeconds = 7350;
  const waitTimeoutSeconds =
    wait || waitsForOperation
      ? Number(values.timeout ?? defaultWaitSeconds)
      : undefined;
  if (
    waitTimeoutSeconds !== undefined &&
    (!Number.isInteger(waitTimeoutSeconds) ||
      waitTimeoutSeconds < 1 ||
      waitTimeoutSeconds > 21_600)
  )
    throw new Error("--timeout must be an integer from 1 to 21600 seconds.");
  if (
    ["sandbox.exec.start", "sandbox.exec.transient"].includes(
      operation.operationId,
    )
  ) {
    remap("arg", "args");
    remap("timeout", "timeoutSeconds");
  } else if (operation.operationId === "interactive.stdin") {
    remap("newline", "addNewLine");
    remap("timeout", "timeoutSeconds");
  } else {
    delete values.timeout;
  }
  if (operation.operationId === "sandbox.workspace.import") {
    if (values.keep === true) values.clearWorkspace = false;
    delete values.keep;
  }
  if (operation.operationId === "service_principal.create") {
    remap("scope", "scopes");
  }
  if (operation.operationId === "billing.checkout.create") {
    remap("account", "accountId");
    remap("price", "priceId");
    remap("plan", "planId");
  }
  if (operation.operationId === "billing.auto_top_up.configure") {
    if (values.enable !== undefined || values.disable !== undefined || !body) {
      if ((values.enable === true) === (values.disable === true))
        throw new Error(
          "billing auto-top-up requires exactly one of --enable or --disable.",
        );
      const enabled = values.enable === true;
      const threshold = Number(values.threshold);
      const target = Number(values.target);
      if (
        enabled &&
        (!Number.isInteger(threshold) ||
          !Number.isInteger(target) ||
          threshold < 0 ||
          target <= 0 ||
          target <= threshold)
      )
        throw new Error(
          "billing auto-top-up --enable requires a non-negative --threshold and a positive --target greater than the threshold.",
        );
      values.enabled = enabled;
      values.thresholdMicrocredits = enabled ? threshold : 0;
      values.targetMicrocredits = enabled ? target : 0;
      for (const key of ["enable", "disable", "threshold", "target"])
        delete values[key];
    }
  }

  if (operation.operationId === "logical_machine.turn.complete") {
    const watermark = values.outputWatermark ?? body?.outputWatermark;
    if (!Number.isSafeInteger(watermark) || Number(watermark) < 0)
      throw new Error(
        "Runtime v2 outputWatermark must be an exact non-negative safe integer.",
      );
    const capture = values.captureBoundaryId ?? body?.captureBoundaryId;
    if (typeof capture !== "string" || !isGuid(capture))
      throw new Error(
        "Runtime v2 turn completion requires a stable UUID captureBoundaryId.",
      );
  }

  if (
    operation.operationId === "managed_service.stop" &&
    values.idempotencyKey !== targets.launchRequestId
  )
    throw new Error(
      "Managed service stop requires the original launchRequestId as --idempotency-key.",
    );
  if (
    publicCommand &&
    ["vnet_attachment.create", "network_service.create"].includes(
      operation.operationId,
    )
  )
    remap("network", "vnetId");
  if (
    publicCommand &&
    ["network_service.create", "network_service.update"].includes(
      operation.operationId,
    )
  )
    remap("attachment", "targetAttachmentId");
  if (
    publicCommand &&
    operation.operationId === "vm_network_configuration.update"
  ) {
    remap("attachment", "attachmentId");
    if (
      values.clearDefaultDns === true &&
      (values.attachmentId !== undefined || body?.attachmentId !== undefined)
    )
      throw new Error("Choose --attachment or --clear-default-dns.");
    if (values.clearDefaultDns === true) values.attachmentId = null;
    if (values.attachmentId === undefined && body?.attachmentId === undefined)
      throw new Error("Specify --attachment or --clear-default-dns.");
    delete values.clearDefaultDns;
  }
  if (
    publicCommand &&
    ["network_service.update", "network_service.delete"].includes(
      operation.operationId,
    )
  )
    delete values.network;
  const query = new URLSearchParams();
  if (
    !publicCommand &&
    operation.method === "DELETE" &&
    /^(vnet|vnet_attachment|network_service)\./.test(operation.operationId)
  ) {
    const expected = values.expectedGeneration ?? body?.expectedGeneration;
    if (!Number.isSafeInteger(expected) || Number(expected) < 1)
      throw new Error(
        "Private network deletion requires an exact positive --expected-generation.",
      );
    query.set("expectedGeneration", String(expected));
    delete values.expectedGeneration;
    if (body) delete body.expectedGeneration;
  }
  if (operation.method === "GET") {
    for (const [key, value] of Object.entries(values)) {
      for (const item of Array.isArray(value) ? value : [value])
        query.append(key, String(item));
    }
  } else {
    body = { ...(body ?? {}), ...values };
  }
  const explicit =
    typeof values.idempotencyKey === "string"
      ? values.idempotencyKey
      : operation.operationId === "snapshot.create" &&
          typeof values.requestId === "string"
        ? values.requestId
        : undefined;
  if (body) delete body.idempotencyKey;
  if (operation.operationId === "snapshot.create" && body)
    delete body.requestId;
  const runtimeOperation =
    !standalone && conditionalOperationIds.has(operation.operationId);
  const session = operation.operationId.startsWith("session.");
  if (
    session &&
    operation.operationId !== "session.open" &&
    !isGuid(targets.sessionId)
  )
    throw new Error("Specify a valid session ID.");
  if (session && operation.method === "POST") {
    const hours = body?.retentionHours;
    if (
      hours !== null &&
      (!Number.isSafeInteger(hours) ||
        Number(hours) < 1 ||
        Number(hours) > 87600)
    )
      throw new Error(
        "Set retentionHours to 1 through 87600 or null for persistent storage.",
      );
    if (
      operation.operationId === "session.retention" &&
      (!Number.isSafeInteger(body?.expectedRevision) ||
        Number(body?.expectedRevision) < 0)
    )
      throw new Error(
        "Use the policyRevision from 'borealis session inspect' as expectedRevision.",
      );
  }
  const retainedStop =
    operation.operationId === "logical_machine.stop.retained";
  if (retainedStop) {
    if (!isGuid(targets.sandboxId)) throw new Error("Specify a valid VM ID.");
    if (
      !Number.isSafeInteger(body?.expectedVersion) ||
      Number(body?.expectedVersion) < 1
    )
      throw new Error(
        "Use --expected-version with the positive integer from 'borealis vm runtime status'.",
      );
  }
  if (
    runtimeOperation &&
    operation.idempotency === "idempotency-key" &&
    (((!publicCommand || retainedStop || session) && !explicit) ||
      (explicit !== undefined && !isGuid(explicit)))
  )
    throw new Error(
      "Runtime v2 mutations require an explicit UUID --idempotency-key; preserve it for reconciliation.",
    );
  if (
    operation.operationId === "logical_machine.checkpoint.pin" &&
    explicit !== targets.pinId
  )
    throw new Error("Checkpoint pin identity must match --idempotency-key.");
  const resolvedIdempotencyKey =
    operation.idempotency === "idempotency-key" ||
    (standalone && operation.method !== "GET")
      ? (explicit ?? randomUUID())
      : runtimeLifecycleMappings[operation.operationId]
        ? (explicit ?? (publicCommand ? randomUUID() : undefined))
        : undefined;
  if (standalone && resolvedIdempotencyKey && !isGuid(resolvedIdempotencyKey))
    throw new Error(
      "Direct supervisor mutations require a UUID --idempotency-key.",
    );

  if (
    operation.operationId === "billing.top_up.create" &&
    body &&
    resolvedIdempotencyKey
  )
    body.idempotencyKey = resolvedIdempotencyKey;
  return {
    path,
    query,
    ...(body && Object.keys(body).length ? { body } : {}),
    ...(resolvedIdempotencyKey
      ? { idempotencyKey: resolvedIdempotencyKey }
      : {}),
    ...(output ? { output } : {}),
    ...(forwardPort === undefined ? {} : { forwardPort }),
    ...(waitTimeoutSeconds !== undefined ? { waitTimeoutSeconds } : {}),
  };
}

function requireCloudPreparedImage(
  values: Record<string, unknown>,
  body: Record<string, unknown> | undefined,
): void {
  if (values.image !== undefined || body?.image !== undefined)
    throw new Error(
      "Creating a VM directly from --image requires a standalone supervisor. On Cloud, build an image with 'borealis image build', then select a prepared revision from 'borealis image list'.",
    );
  if (values.runtime !== undefined && values.runtime !== "microvm")
    throw new Error("VM creation requires a prepared microVM image on Cloud.");
  if (body?.runtime !== undefined) {
    const runtime = body.runtime as Record<string, unknown> | null;
    if (
      !runtime ||
      runtime.kind !== "microvm" ||
      typeof runtime.templateId !== "string" ||
      !runtime.templateId ||
      !Number.isSafeInteger(runtime.templateRevision) ||
      Number(runtime.templateRevision) < 1 ||
      !["x86_64", "aarch64"].includes(String(runtime.architecture))
    )
      throw new Error(
        "Cloud VM creation requires a prepared microVM image ID, revision, and architecture.",
      );
    values.runtimeTemplate ??= runtime.templateId;
    values.templateRevision ??= runtime.templateRevision;
    values.architecture ??= runtime.architecture;
    const resources = runtime.resources as Record<string, unknown> | undefined;
    values.vcpu ??= resources?.vcpu ?? 1;
    values.memoryMib ??= resources?.memoryMiB ?? 2048;
    values.rootDisk ??= resources?.rootDiskGiB ?? 20;
  }
  values.runtime = "microvm";
}

function prepareStandaloneSandbox(
  values: Record<string, unknown>,
  body: Record<string, unknown> | undefined,
): void {
  if (
    values.runtime === "container" ||
    values.cpu !== undefined ||
    values.memory !== undefined
  )
    throw new Error(
      "The standalone supervisor creates microVMs. Use --vcpu and --memory-mib for the VM shape.",
    );
  const image = values.image ?? body?.image;
  const providedRuntime = body?.runtime;
  if (
    providedRuntime !== undefined &&
    (typeof providedRuntime !== "object" ||
      !providedRuntime ||
      Array.isArray(providedRuntime))
  )
    throw new Error("The standalone sandbox runtime must be an object.");
  const runtime = {
    ...(providedRuntime as Record<string, unknown> | undefined),
  };
  const template =
    values.runtimeTemplate ?? runtime.templateId ?? body?.templateId;
  const revision =
    values.templateRevision ??
    runtime.templateRevision ??
    body?.templateRevision;
  if (runtime.kind !== undefined && runtime.kind !== "microvm")
    throw new Error("The standalone supervisor creates microVMs.");
  if (image !== undefined && (template !== undefined || revision !== undefined))
    throw new Error(
      "Specify an OCI --image or a prepared image with --prepared-image and --revision.",
    );
  if (
    image === undefined &&
    (typeof template !== "string" ||
      !Number.isSafeInteger(revision) ||
      Number(revision) < 1)
  )
    throw new Error(
      "Standalone VM creation requires --image, or --prepared-image and --revision.",
    );
  const architecture = values.architecture ?? runtime.architecture;
  if (
    architecture !== undefined &&
    architecture !== "x86_64" &&
    architecture !== "aarch64"
  )
    throw new Error("--architecture must be x86_64 or aarch64.");
  const shape = {
    ...(runtime.resources as Record<string, unknown> | undefined),
  };
  if (values.vcpu !== undefined) shape.vcpu = values.vcpu;
  if (values.memoryMib !== undefined) shape.memoryMiB = values.memoryMib;
  if (values.rootDisk !== undefined) shape.rootDiskGiB = values.rootDisk;
  if (Object.keys(shape).length) {
    shape.vcpu ??= 1;
    shape.memoryMiB ??= 2048;
    shape.rootDiskGiB ??= 20;
  }
  const policy = values.checkpointPolicy;
  if (policy !== undefined && policy !== "Disabled" && policy !== "AgentTurn")
    throw new Error("--checkpoint-policy must be Disabled or AgentTurn.");
  values.runtime = {
    ...runtime,
    ...(policy === undefined ? {} : { checkpointPolicy: policy }),
    kind: "microvm",
    ...(template !== undefined
      ? { templateId: template, templateRevision: revision }
      : {}),
    ...(architecture !== undefined ? { architecture } : {}),
    ...(Object.keys(shape).length ? { resources: shape } : {}),
  };
  for (const key of [
    "runtimeTemplate",
    "checkpointPolicy",
    "templateRevision",
    "architecture",
    "vcpu",
    "memoryMib",
    "rootDisk",
  ])
    delete values[key];
}

export async function readBoundedSecretStdin(
  stream: Readable,
  signal?: AbortSignal,
  label = "Registry secret",
): Promise<string> {
  signal?.throwIfAborted();
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const cleanup = (): void => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
      stream.pause();
    };
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        reject(error);
        return;
      }
      const secret = Buffer.concat(chunks).toString("utf8").trim();
      if (!secret) reject(new Error(`${label} from stdin is empty.`));
      else resolve(secret);
    };
    const onData = (chunk: Buffer | string): void => {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += value.byteLength;
      if (bytes > 65_536) {
        finish(new Error(`${label} from stdin exceeds 64 KiB.`));
        return;
      }
      chunks.push(value);
    };
    const onEnd = (): void => finish();
    const onError = (error: Error): void => finish(error);
    const onAbort = (): void => finish(signal?.reason);
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    stream.resume();
  });
}

export function targetFromPath(
  operation: Operation,
  requestPath: string,
): Record<string, string> {
  const template = operation.path.split("/");
  const actual = requestPath.split("/");
  return Object.fromEntries(
    template.flatMap((part, index) =>
      part.startsWith("{")
        ? [[part.slice(1, -1), decodeURIComponent(actual[index]!)]]
        : [],
    ),
  );
}
