#!/usr/bin/env node
// `telegram-mcp <command>` runs the CLI; no arguments starts the MCP server (stdio).
if (process.argv[2]) await import("../dist/cli.js")
else await import("../dist/server.js")
