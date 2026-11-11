/**
 * MCP server: exposes the tools from src/core/tools.ts and the taste board as an MCP App
 * (a ui:// resource rendered inline by Claude.ai / Claude Desktop / other MCP-Apps hosts).
 */
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ROOT } from "../core/store.ts";
import { BOARD_URI, TOOLS, runTool } from "../core/tools.ts";

export const MCP_APP_MIME = "text/html;profile=mcp-app";

export function boardHtml(): string {
  return fs.readFileSync(path.join(ROOT, "ui", "board.html"), "utf8");
}

export function createMcpServer(): McpServer {
  const server = new McpServer(
    { name: "taste-shop", version: "0.1.0" },
    {
      instructions:
        "Agent-first second-hand marketplace (Munich) with a taste-capturing harness. For any shopping request: " +
        "1) get_taste_profile, 2) start_taste_session (shows a visual swipe board), 3) let the user react, " +
        "4) get_recommendations → present the top 3 with reasons, 5) offer save_taste_profile.",
    },
  );

  server.registerResource(
    "taste-board",
    BOARD_URI,
    { title: "Taste board", description: "Swipe board + moodboard for capturing visual taste", mimeType: MCP_APP_MIME },
    async () => ({
      contents: [
        {
          uri: BOARD_URI,
          mimeType: MCP_APP_MIME,
          text: boardHtml(),
          _meta: {
            ui: {
              csp: { resourceDomains: ["https://img.kleinanzeigen.de"], connectDomains: [] },
              prefersBorder: true,
            },
          },
        },
      ],
    }),
  );

  for (const def of TOOLS) {
    const meta: Record<string, unknown> = {};
    if (def.ui || def.visibility) {
      meta.ui = { ...(def.ui ? { resourceUri: BOARD_URI } : {}), ...(def.visibility ? { visibility: def.visibility } : {}) };
      if (def.ui) meta["ui/resourceUri"] = BOARD_URI; // legacy key for older hosts
    }
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.input,
        annotations: { readOnlyHint: !["submit_feedback", "save_taste_profile", "update_taste_profile", "refine_session", "start_taste_session", "contact_seller"].includes(def.name), ...(def.name === "contact_seller" ? { destructiveHint: false, openWorldHint: true } : {}) },
        _meta: meta,
      },
      async (args: any) => {
        try {
          const out = await runTool(def.name, args, "mcp");
          const images = (out.images ?? []).map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType }));
          return { content: [{ type: "text" as const, text: out.text }, ...images], ...(out.data ? { structuredContent: out.data } : {}) };
        } catch (e: any) {
          return { isError: true, content: [{ type: "text" as const, text: String(e.message ?? e) }] };
        }
      },
    );
  }
  return server;
}
