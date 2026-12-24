#!/usr/bin/env node
// Rig Architect's provider. Usage: node rig-architect-server.mjs --port <n>
// The routes and how a start runs: architect.mjs. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import { createServer } from "./architect.mjs";

const i = process.argv.indexOf("--port");
const port = Number(i > -1 ? process.argv[i + 1] : 0);
const server = createServer();
server.listen(port, "127.0.0.1", () =>
  console.log(
    `studio-rig-architect: http://127.0.0.1:${server.address().port}/api/rig-architect/library`,
  ),
);
