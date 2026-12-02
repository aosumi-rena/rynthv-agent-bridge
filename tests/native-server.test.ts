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
  const audioTempo = {
    available: true, bpm: 120, alternativeBPMs: [60, 240],
    start: 1, total: 2, beatLocations: [0, 0.5],
  };
  const articulations = {
    available: true, start: 1, total: 1,
    articulations: [{ name: "staccato", requiresTechniqueAuxiliary: false }],
  };
  const groupRow = {
    trackIndex: 1, groupIndex: 2, name: "Verse", noteCount: 3,
    offset: 0, begin: 0, end: 1411200000, shared: true, canUnlink: true,
  };
  const host = {
    protocolVersion: 3, host: "rynthv", sessionId: randomUUID(), token: randomUUID(),
    capabilities: [
      { kind: "query", action: "ping", description: "Ping", schema: {}, writes: false, contextFor: [] },
      { kind: "query", action: "get_track", description: "Read track", schema: {}, writes: false, contextFor: ["rename_track"] },
      { kind: "command", action: "rename_track", description: "Rename track", schema: {}, writes: true, contextFor: [] },
      { kind: "command", action: "set_track_mixer", description: "Edit mixer", schema: {}, writes: true, contextFor: [] },
      { kind: "query", action: "get_audio_tempo", description: "Read saved tempo analysis", schema: {}, writes: false, contextFor: [] },
      { kind: "query", action: "get_instrument_articulations", description: "Read model articulations", schema: {}, writes: false, contextFor: [] },
      { kind: "query", action: "get_group", description: "Read group reference", schema: {}, writes: false, contextFor: ["unlink_group"] },
      { kind: "command", action: "unlink_group", description: "Unlink group reference", schema: {}, writes: true, contextFor: [] },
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
  const writes: string[] = [];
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
        const groupAction = request.action === "get_group" || request.action === "unlink_group";
        const scope = groupAction ? "private-group-reference" : "private-track";
        if (request.kind === "command") {
          writes.push(request.action);
          assert.equal(request.expectedRevision, "private-revision");
          assert.equal(request.target, scope);
          assert.equal(request.expectedEffect, "mustChange");
          if (groupAction) {
            assert.deepEqual(request.args, { trackIndex: 1, groupIndex: 2 });
          } else {
            assert.equal(request.action, "rename_track");
            assert.deepEqual(request.args, { trackIndex: 1, name: "Lead" });
          }
        }
        const result = request.action === "get_audio_tempo" ? audioTempo
          : request.action === "get_instrument_articulations" ? articulations
          : request.action === "unlink_group" ? { changed: true, readback: { ...groupRow, shared: false, canUnlink: false } }
          : groupAction ? groupRow
          : { trackIndex: 1 };
        const target = path.join(outbox, name);
        await writeFile(target + ".tmp", JSON.stringify({
          protocolVersion: 3, id: request.id, sessionId: request.sessionId,
          ok: true, revision: "private-revision", target: scope, result,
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
    assert.deepEqual(writes, ["rename_track"]);
    assert.equal((await call("sv_command", { action: "rename_track", contextId })).error.code, "WRITE_CONTEXT_REQUIRED");

    for (const [action, result] of [
      ["get_audio_tempo", audioTempo],
      ["get_instrument_articulations", articulations],
    ] as const) {
      const description = await call("sv_describe", { action });
      assert.equal(description.actions[0].action, action);
      assert.deepEqual(await call("sv_query", { action, args: { trackIndex: 1 } }), { result });
      assert.equal((await call("sv_query", { action, contextMode: "writeIntent" })).error.code, "NO_WRITE_SCOPE");
    }
    const groupLocator = { trackIndex: 1, groupIndex: 2 };
    const group = await call("sv_query", { action: "get_group", args: groupLocator, contextMode: "writeIntent" });
    assert.ok(group.contextId);
    assert.deepEqual(group.result, groupRow);
    assert.equal((await call("sv_command", { action: "rename_track", contextId: group.contextId })).error.code, "CONTEXT_SCOPE_MISMATCH");
    assert.deepEqual(await call("sv_command", { action: "unlink_group", args: groupLocator, contextId: group.contextId }),
      { result: { changed: true, readback: { ...groupRow, shared: false, canUnlink: false } } });
    assert.equal((await call("sv_command", { action: "unlink_group", args: groupLocator, contextId: group.contextId })).error.code, "WRITE_CONTEXT_REQUIRED");

    const oldContextId = await readIntent();
    host.sessionId = randomUUID();
    host.token = randomUUID();
    await publishHost();
    assert.equal((await call("sv_command", { action: "rename_track", contextId: oldContextId })).error.code, "WRITE_CONTEXT_REQUIRED");
    assert.deepEqual(writes, ["rename_track", "unlink_group"]);
  } finally {
    running = false;
    await fakeHost;
    await client.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
