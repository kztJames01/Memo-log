// `memo-log-mcp`: the stdio MCP server as its own executable (dist/mcp.js). It runs the same code
// as `memo-log mcp`, so every flag of that subcommand works here too (for example --root).
import { runCli } from "../cli/runCli.js";

const main = async (): Promise<void> => {
  process.exitCode = await runCli(["mcp", ...process.argv.slice(2)]);
};

void main();
