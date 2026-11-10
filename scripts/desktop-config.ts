/**
 * Prints the snippet for Claude Desktop's claude_desktop_config.json (Settings → Developer → Edit Config),
 * with absolute paths for THIS checkout. Claude Desktop runs the server locally over stdio — no tunnel needed.
 *
 *   npm run desktop-config
 */
import os from "node:os";
import path from "node:path";
import { ROOT } from "../src/core/store.ts";

const tsx = path.join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
const snippet = {
  mcpServers: {
    "taste-shop": {
      command: tsx,
      args: [path.join(ROOT, "src", "mcp", "stdio.ts")],
      env: {
        TASTE_PROFILE_DIR: path.join(os.homedir(), ".taste-shop", "profile"),
        PORT: "3000",
        // Claude Desktop starts servers with a minimal PATH; make sure `node` is found.
        PATH: `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
      },
    },
  },
};
console.log(JSON.stringify(snippet, null, 2));
console.error(`\nPaste the "taste-shop" entry into "mcpServers" in claude_desktop_config.json, save, and restart Claude Desktop.
Config file: ${process.platform === "darwin" ? "~/Library/Application Support/Claude/claude_desktop_config.json" : "%APPDATA%\\Claude\\claude_desktop_config.json"}`);
