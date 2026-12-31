#!/usr/bin/env node
// Contacts' provider. Usage: node contacts-server.mjs --port <n>
// The routes and the list: contacts.mjs. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import { createServer } from "./contacts.mjs";

const i = process.argv.indexOf("--port");
const port = Number(i > -1 ? process.argv[i + 1] : 0);
const server = createServer();
server.listen(port, "127.0.0.1", () =>
  console.log(`studio-contacts: http://127.0.0.1:${server.address().port}/api/contacts/list`),
);
