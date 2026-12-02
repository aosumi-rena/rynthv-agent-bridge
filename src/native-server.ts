import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";

import { PROTOCOL_VERSION, SERVER_VERSION } from "./config.js";
import { BridgeError, toPublicError } from "./errors.js";
import {
  NativeIpcClient, sameHost,
  type NativeActionKind, type NativeEffect, type NativeGuard, type NativeHost,
} from "./ipc/native-ipc-client.js";

const CONTEXT_TTL_MS = 60_000;
const CONTEXT_LIMIT = 64;
const action = z.string().regex(/^[a-z][a-z0-9_]{0,79}$/u);
const args = z.record(z.string(), z.unknown()).default({});
const effect = z.enum(["mustChange", "allowAlreadySatisfied"]).default("mustChange");
const contextId = z.string().uuid();

interface WriteContext {
  host: NativeHost;
  guard: NativeGuard;
  actions: readonly string[];
  expiresAt: number;
}

function asResult(value: unknown, isError = false): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], isError };
}

async function call(operation: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return asResult(await operation());
  } catch (error) {
    return asResult({ error: toPublicError(error) }, true);
  }
}

export function createNativeServer(hostName: string, directory: string): McpServer {
  const hostClient = new NativeIpcClient(directory, hostName);
  const contexts = new Map<string, WriteContext>();
  let previousHost: NativeHost | undefined;

  const server = new McpServer({ name: hostName + "-agent-bridge", version: SERVER_VERSION });

  async function currentHost() {
    const host = await hostClient.host();
    if (previousHost && !sameHost(host, previousHost)) contexts.clear();
    previousHost = host;
    return host;
  }

  function findCapability(host: NativeHost, kind: NativeActionKind, name: string) {
    const capability = host.capabilities.find(item => item.kind === kind && item.action === name);
    if (!capability) throw new BridgeError("The current host does not support this action.", "UNKNOWN_ACTION");
    return capability;
  }

  async function status() {
    try {
      const host = await currentHost();
      const { result } = await hostClient.send(host, "query", "ping", {});
      return { host: host.host, connected: true, fresh: true, protocolVersion: PROTOCOL_VERSION, result };
    } catch (error) {
      contexts.clear();
      previousHost = undefined;
      return { host: hostName, connected: false, fresh: false, error: toPublicError(error) };
    }
  }

  function saveContext(context: WriteContext) {
    const now = Date.now();
    for (const [key, value] of contexts) if (value.expiresAt <= now) contexts.delete(key);
    const oldest = contexts.keys().next();
    if (contexts.size >= CONTEXT_LIMIT && !oldest.done) contexts.delete(oldest.value);
    const id = randomUUID();
    contexts.set(id, context);
    return id;
  }

  async function write(
    host: NativeHost,
    kind: "command" | "ui",
    name: string,
    payload: Record<string, unknown>,
    id: string | undefined,
    expectedEffect: NativeEffect,
  ) {
    const context = id === undefined ? undefined : contexts.get(id);
    if (!id || !context || context.expiresAt <= Date.now() || !sameHost(host, context.host)) {
      throw new BridgeError("Query this target with contextMode=writeIntent first.", "WRITE_CONTEXT_REQUIRED");
    }
    if (!context.actions.includes(name)) {
      throw new BridgeError("This context cannot authorize the requested action.", "CONTEXT_SCOPE_MISMATCH");
    }
    contexts.delete(id);
    const { result } = await hostClient.send(host, kind, name, payload, context.guard, expectedEffect);
    return { result };
  }

  server.registerTool("sv_status", {
    description: "Check whether the native editor bridge is ready to serve requests.",
    inputSchema: { operation: z.enum(["bridge", "host", "ping"]).default("bridge") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => call(status));

  server.registerTool("sv_describe", {
    description: "List native editor capabilities or describe one supported action.",
    inputSchema: { action: action.optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, input => call(async () => {
    const host = await currentHost();
    const actions = host.capabilities.filter(item => input.action === undefined || item.action === input.action);
    if (input.action && actions.length === 0) {
      throw new BridgeError("The current host does not support this action.", "UNKNOWN_ACTION");
    }
    return {
      host: host.host,
      actions: input.action === undefined ? actions.map(({ schema: _schema, ...summary }) => summary) : actions,
    };
  }));

  server.registerTool("sv_query", {
    description: "Read live native editor state. Use writeIntent on the specific target before a command.",
    inputSchema: {
      action, args,
      contextMode: z.enum(["readOnly", "writeIntent"]).default("readOnly"),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, input => call(async () => {
    const host = await currentHost();
    const capability = findCapability(host, "query", input.action);
    const forWrite = input.contextMode === "writeIntent";
    if (forWrite && capability.contextFor.length === 0) {
      throw new BridgeError("This query cannot authorize commands. Describe the target query first.", "NO_WRITE_SCOPE");
    }
    const response = await hostClient.send(host, "query", input.action, input.args);
    if (!forWrite) return { result: response.result };
    if (!response.target) throw new BridgeError("The editor did not bind a write target.", "NO_WRITE_SCOPE");
    const id = saveContext({
      host, guard: { revision: response.revision, target: response.target },
      actions: capability.contextFor, expiresAt: Date.now() + CONTEXT_TTL_MS,
    });
    return { contextId: id, result: response.result };
  }));

  server.registerTool("sv_command", {
    description: "Apply one native editor command with a fresh, single-use write context and one Undo step.",
    inputSchema: { action, args, contextId, expectedEffect: effect },
    annotations: { destructiveHint: true, openWorldHint: false },
  }, input => call(async () => {
    const host = await currentHost();
    findCapability(host, "command", input.action);
    return write(host, "command", input.action, input.args, input.contextId, input.expectedEffect);
  }));

  server.registerTool("sv_ui", {
    description: "Run a native editor UI action. Mutations require a fresh write context.",
    inputSchema: { action, args, contextId: contextId.optional(), expectedEffect: effect },
    annotations: { openWorldHint: false },
  }, input => call(async () => {
    const host = await currentHost();
    if (findCapability(host, "ui", input.action).writes) {
      return write(host, "ui", input.action, input.args, input.contextId, input.expectedEffect);
    }
    const { result } = await hostClient.send(host, "ui", input.action, input.args);
    return { result };
  }));

  server.registerTool("sv_review", {
    description: "Read the current native editor connection status.",
    inputSchema: { operation: z.literal("status").default("status") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => call(status));

  return server;
}

export async function runNativeStdioServer(host: string, directory: string): Promise<void> {
  await createNativeServer(host, directory).connect(new StdioServerTransport());
}
