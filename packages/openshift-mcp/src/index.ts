#!/usr/bin/env node
import { loadEnv } from "@nrs/auth";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createOpenShiftServer } from "./server.js";
import { requireAllowedNamespaces } from "./policy.js";

loadEnv();
let server;
try {
  requireAllowedNamespaces();
  server = createOpenShiftServer();
} catch (err) {
  process.stderr.write(`raven-openshift: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
const transport = new StdioServerTransport();
await server.connect(transport);
