import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createNativeServer } from "../src/native-server.js";

test("native MCP only publishes scoped, one-use writes to the current host", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mcp-native-test-"));
  const inbox = path.join(directory, "requests");
  const outbox = path.join(directory, "responses");
  await Promise.all([mkdir(inbox), mkdir(outbox)]);
  const host = {
    protocolVersion: 3, host: "rynthv", sessionId: randomUUID(), token: randomUUID(),
    capabilities: [
      { kind: "query", action: "ping", description: "Ping", schema: {}, writes: false, contextFor: [] },
      { kind: "query", action: "get_track", description: "Read track", schema: {}, writes: false, contextFor: ["rename_track"] },
      { kind: "command", action: "rename_track", description: "Rename track", schema: {}, writes: true, contextFor: [] },
      { kind: "command", action: "set_track_mixer", description: "Edit mixer", schema: {}, writes: true, contextFor: [] },
    ],
  };
  async function publishHost() {
    const file = path.join(directory, "host.json");
    await writeFile(file + ".tmp", JSON.stringify(host));
    await rename(file + ".tmp", file);
  }
  await publishHost();

  const server = createNativeServer("rynthv", directory);
  const client = new Client({ name: "native-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  let running = true;
  let writes = 0;
  const processed = new Set<string>();
  const fakeHost = (async () => {
    while (running) {
      for (const name of await readdir(inbox)) {
        if (!name.endsWith(".json") || processed.has(name)) continue;
        processed.add(name);
        const file = path.join(inbox, name);
        const request = JSON.parse(await readFile(file, "utf8"));
        assert.equal(request.protocolVersion, 3);
        assert.equal(request.sessionId, host.sessionId);
        assert.equal(request.token, host.token);
        assert.equal(name, request.id + ".json");
        assert.ok(request.deadlineEpochMs >= Date.now());
        if (request.kind === "command") {
          writes++;
          assert.equal(request.action, "rename_track");
          assert.equal(request.expectedRevision, "private-revision");
          assert.equal(request.target, "private-track");
          assert.equal(request.expectedEffect, "mustChange");
          assert.deepEqual(request.args, { trackIndex: 1, name: "Lead" });
        }
        const target = path.join(outbox, name);
        await writeFile(target + ".tmp", JSON.stringify({
          protocolVersion: 3, id: request.id, sessionId: request.sessionId,
          ok: true, revision: "private-revision", target: "private-track",
          result: { trackIndex: 1 },
        }));
        await rename(target + ".tmp", target);
      }
      await sleep(5);
    }
  })();
  try {
    async function call(name: string, args: Record<string, unknown>) {
      const reply = await client.callTool({ name, arguments: args });
      assert.ok(Array.isArray(reply.content));
      const first = reply.content[0];
      assert.ok(first?.type === "text");
      assert.doesNotMatch(first.text, /private-|token/u);
      return JSON.parse(first.text);
    }
    assert.equal((await call("sv_status", {})).connected, true);
    const description = await call("sv_describe", { action: "get_track" });
    assert.deepEqual(description.actions[0].contextFor, ["rename_track"]);
    assert.equal((await call("sv_query", { action: "get_track" })).contextId, undefined);
    async function readIntent() {
      return (await call("sv_query", {
        action: "get_track", args: { trackIndex: 1 }, contextMode: "writeIntent",
      })).contextId as string;
    }
    const contextId = await readIntent();
    assert.ok(contextId);
    assert.equal((await call("sv_command", { action: "set_track_mixer", contextId })).error.code, "CONTEXT_SCOPE_MISMATCH");
    await call("sv_command", { action: "rename_track", contextId, args: { trackIndex: 1, name: "Lead" } });
    assert.equal(writes, 1);
    assert.equal((await call("sv_command", { action: "rename_track", contextId })).error.code, "WRITE_CONTEXT_REQUIRED");

    const oldContextId = await readIntent();
    host.sessionId = randomUUID();
    host.token = randomUUID();
    await publishHost();
    assert.equal((await call("sv_command", { action: "rename_track", contextId: oldContextId })).error.code, "WRITE_CONTEXT_REQUIRED");
    assert.equal(writes, 1);
  } finally {
    running = false;
    await fakeHost;
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
