#!/usr/bin/env node

import { loadConfig, SERVER_NAME, SERVER_VERSION } from "./config.js";
import { runStdioServer } from "./server.js";
import { rynthvBridgeDirectory } from "./ipc/native-ipc-client.js";
import { runNativeStdioServer } from "./native-server.js";

async function main(): Promise<void> {
  const options = process.argv.slice(2);
  if (options.length === 2 && options[0] === "--native" && options[1] === "rynthv") {
    await runNativeStdioServer("rynthv", rynthvBridgeDirectory());
    return;
  }
  if (options.length) throw new Error("Usage: node dist/src/cli.js [--native rynthv]");
  const config = loadConfig();
  console.error(
    `${SERVER_NAME} v${SERVER_VERSION} using IPC directory ${config.paths.directory}`,
  );
  await runStdioServer(config);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
