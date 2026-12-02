import { randomUUID } from "node:crypto";
import { open, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as z from "zod/v4";

import { PROTOCOL_VERSION } from "../config.js";
import {
  BridgeProtocolError, BridgeRemoteError, BridgeTimeoutError, BridgeUnavailableError,
} from "../errors.js";

const RECORD = z.record(z.string(), z.unknown());
const ACTION = z.string().regex(/^[a-z][a-z0-9_]{0,79}$/u);
const ID = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
const KIND = z.enum(["query", "command", "ui"]);
const capability = z.object({
  kind: KIND,
  action: ACTION,
  description: z.string().min(1).max(2048),
  schema: RECORD,
  writes: z.boolean(),
  contextFor: z.array(ACTION).max(64),
});
const descriptor = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  host: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
  sessionId: ID,
  token: z.string().min(16).max(512),
  capabilities: z.array(capability).max(256),
});
const response = z.discriminatedUnion("ok", [
  z.object({
    protocolVersion: z.literal(PROTOCOL_VERSION), id: ID, sessionId: ID,
    ok: z.literal(true), revision: z.string().min(1).max(256),
    target: z.string().min(1).max(512).optional(),
    result: z.json(),
  }),
  z.object({
    protocolVersion: z.literal(PROTOCOL_VERSION), id: ID, sessionId: ID,
    ok: z.literal(false),
    error: z.object({ code: z.string().min(1).max(80), message: z.string().max(4096) }),
  }),
]);
const RESPONSE_BYTES = 256 * 1024;
const REQUEST_BYTES = 32 * 1024;
const TIMEOUT_MS = 8_000;

export type NativeActionKind = z.infer<typeof KIND>;
export type NativeHost = z.infer<typeof descriptor>;
export type NativeEffect = "mustChange" | "allowAlreadySatisfied";
export interface NativeGuard {
  readonly revision: string;
  readonly target: string;
}

export function rynthvBridgeDirectory(env = process.env, platform = process.platform): string {
  const override = env.RYNTHV_AGENT_BRIDGE_DIR;
  if (override) {
    if (!path.isAbsolute(override)) throw new Error("RYNTHV_AGENT_BRIDGE_DIR must be absolute.");
    return override;
  }
  const home = env.HOME ?? os.homedir();
  if (platform === "win32") {
    if (!env.LOCALAPPDATA) throw new Error("LOCALAPPDATA is not set.");
    return path.join(env.LOCALAPPDATA, "RynthV", "agent-bridge");
  }
  const root = platform === "darwin" ? path.join(home, "Library", "Application Support")
    : env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME
    : path.join(home, ".config");
  return path.join(root, "RynthV", "agent-bridge");
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function readJson(filename: string): Promise<unknown> {
  const file = await open(filename, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > RESPONSE_BYTES) {
      throw new BridgeProtocolError("Native IPC file is invalid or exceeds the response limit.");
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new BridgeProtocolError("Native IPC file changed during read.");
    try {
      return JSON.parse(bytes.toString("utf8", 0, length)) as unknown;
    } catch {
      throw new BridgeProtocolError("Native IPC file is not valid JSON.");
    }
  } finally {
    await file.close();
  }
}

export function sameHost(one: NativeHost, two: NativeHost): boolean {
  return one.sessionId === two.sessionId && one.token === two.token;
}

export class NativeIpcClient {
  private active = 0;

  public constructor(
    private readonly directory: string,
    private readonly hostName: string,
  ) {}

  public async host(): Promise<NativeHost> {
    try {
      const parsed = descriptor.safeParse(await readJson(path.join(this.directory, "host.json")));
      if (!parsed.success || parsed.data.host !== this.hostName) {
        throw new BridgeProtocolError("Unrecognized native host descriptor.");
      }
      const seen = new Set<string>();
      for (const entry of parsed.data.capabilities) {
        const key = [entry.kind, entry.action].join(":");
        if (seen.has(key) || (entry.kind === "query" && entry.writes)
          || (entry.kind === "command" && !entry.writes)) {
          throw new BridgeProtocolError("Invalid native capability catalog.");
        }
        seen.add(key);
      }
      return parsed.data;
    } catch (error) {
      if (isMissing(error)) {
        throw new BridgeUnavailableError("Open the editor and enable its local agent bridge.");
      }
      throw error;
    }
  }

  public async send(
    host: NativeHost,
    kind: NativeActionKind,
    action: string,
    args: Record<string, unknown>,
    guard?: NativeGuard,
    expectedEffect?: NativeEffect,
  ) {
    if (this.active >= 8) {
      throw new BridgeRemoteError("BRIDGE_BUSY", "Native request limit reached.");
    }
    this.active++;
    const id = randomUUID();
    const request = path.join(this.directory, "requests", id + ".json");
    const staging = request + ".tmp";
    const reply = path.join(this.directory, "responses", id + ".json");
    const deadlineEpochMs = Date.now() + TIMEOUT_MS;
    let ownsStaging = false;
    let published = false;
    try {
      const message = JSON.stringify({
        protocolVersion: PROTOCOL_VERSION, id, sessionId: host.sessionId, token: host.token,
        kind, action, args, deadlineEpochMs,
        ...(guard ? { expectedRevision: guard.revision, target: guard.target, expectedEffect } : {}),
      });
      if (Buffer.byteLength(message) > REQUEST_BYTES) {
        throw new BridgeRemoteError("REQUEST_TOO_LARGE", "Native request exceeds the size limit.");
      }
      await writeFile(staging, message, { flag: "wx", mode: 0o600 });
      ownsStaging = true;
      await rename(staging, request);
      published = true;
      while (Date.now() < deadlineEpochMs) {
        let value: unknown;
        try {
          value = await readJson(reply);
        } catch (error) {
          if (!isMissing(error)) throw error;
          await sleep(25);
          continue;
        }
        const parsed = response.safeParse(value);
        if (!parsed.success || parsed.data.id !== id || parsed.data.sessionId !== host.sessionId) {
          throw new BridgeProtocolError("Native response does not match the active request.");
        }
        if (!sameHost(host, await this.host())) {
          throw new BridgeRemoteError("HOST_SESSION_CHANGED", "Native editor session changed.");
        }
        if (!parsed.data.ok) {
          throw new BridgeRemoteError(parsed.data.error.code, parsed.data.error.message);
        }
        return parsed.data;
      }
      throw new BridgeTimeoutError(guard === undefined
        ? "The native editor did not reply before the deadline."
        : "The command outcome is unknown. Read the target again before sending another command.");
    } catch (error) {
      if (isMissing(error)) throw new BridgeUnavailableError("Native editor bridge disappeared.");
      throw error;
    } finally {
      await Promise.allSettled([
        ...(published ? [rm(request, { force: true }), rm(reply, { force: true })] : []),
        ...(ownsStaging ? [rm(staging, { force: true })] : []),
      ]);
      this.active--;
    }
  }
}
