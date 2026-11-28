import { defineConfig } from "tsup";

export default defineConfig({
  // dist/index.js is the CLI and library entry; dist/mcp.js is the `memo-log-mcp` bin (stdio MCP server).
  entry: { index: "src/index.ts", mcp: "src/mcp/bin.ts" },
  clean: true,
  format: ["esm"],
  dts: true,
  sourcemap: true,
  target: "node20",
  shims: false,
  banner: {
    js: "#!/usr/bin/env node",
  },
});
