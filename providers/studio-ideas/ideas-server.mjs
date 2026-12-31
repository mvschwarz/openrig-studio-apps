#!/usr/bin/env node
// Ideas' provider. Usage: node ideas-server.mjs --port <n>
// The routes and the board: ideas.mjs. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import { createServer } from "./ideas.mjs";

const i = process.argv.indexOf("--port");
const port = Number(i > -1 ? process.argv[i + 1] : 0);
const server = createServer();
server.listen(port, "127.0.0.1", () =>
  console.log(`studio-ideas: http://127.0.0.1:${server.address().port}/api/ideas/board`),
);
