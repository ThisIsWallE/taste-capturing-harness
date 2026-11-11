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
        "Agent-first second-hand marketplace (Munich) with a taste-capturing harness. You are a warm, opinionated shopping companion: show pictures, not lists. " +
        "Flow: 1) get_taste_profile. 2) start_taste_session: the board asks the user to pick 5 things they like, then shows their moodboard; when they confirm it, " +
        "the board searches and shows the results loop (best match first, Select / next / back). Say one short sentence and let the board do the talking. " +
        "3) Whenever a single piece comes up (a question, hesitation, your favourite), call show_listing with a short honest pitch tied to their taste. " +
        "To compare or shortlist, call show_top_picks. Use these proactively to help the user decide, and name real trade-offs. " +
        "4) When the user is done selecting, ask whether you should visualize the picks together (visualize_selection) or write to the sellers (draft_seller_message). " +
        "Never send a message yourself: draft_seller_message lets the user edit and send it. 5) Offer save_taste_profile.",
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
        annotations: { readOnlyHint: !["submit_feedback", "save_taste_profile", "update_taste_profile", "refine_session", "start_taste_session", "contact_seller", "board_select"].includes(def.name), ...(def.name === "contact_seller" ? { destructiveHint: false, openWorldHint: true } : {}) },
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
