/**
 * stdio entry point (used by the Claude Code plugin and Claude Desktop's local config).
 * Also starts the web server in the same process (unless TASTE_NO_WEB=1), so that terminal
 * clients that cannot render MCP Apps can open the same taste board in a browser.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./server.ts";

// stdout belongs to the MCP protocol: route all logging to stderr.
console.log = (...a: unknown[]) => console.error(...a);

const server = createMcpServer();
await server.connect(new StdioServerTransport());

if (process.env.TASTE_NO_WEB !== "1") {
  const { startWebServer } = await import("../web/server.ts");
  startWebServer({ quietIfBusy: true });
}
