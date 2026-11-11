/**
 * The WebMCP toolset of the human website: one tool per control a person can use, nothing more.
 * No shortcuts like "search with filters and return everything": an agent has to operate the page
 * the way a person would (type into the search box, press the button, page through results, open a listing),
 * and decide which controls matter, ads and decorative filters included.
 *
 * Single source of truth: web/index.html registers these (and binds each to its implementation by name),
 * and the documentation (/docs.md) lists them. Tools that belong to another page return an error saying so.
 */
export type WebMcpPage = "any" | "results" | "listing";

export interface WebMcpToolDef {
  name: string;
  title: string;
  page: WebMcpPage;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  annotations?: { readOnlyHint?: boolean; consequentialHint?: boolean; untrustedContentHint?: boolean };
}

const none = { type: "object" as const, properties: {} };
const CATEGORIES = ["Kommode", "Lampe", "Couchtisch", "Beistelltisch", "Teppich"];

export const WEBMCP_TOOLS: WebMcpToolDef[] = [
  // ---- reading the page ----
  { name: "read_page", title: "Read page", page: "any", annotations: { readOnlyHint: true, untrustedContentHint: true },
    description: "Read what the page currently shows: on the result list the search field, active filters, page number and the 25 result rows (title, price, location, date, text snippet, listing_id); on a listing page the title, price, location, ad id, description and seller. Ads are included as they appear on the page.",
    inputSchema: none },
  { name: "view_photo", title: "View photo", page: "listing", annotations: { readOnlyHint: true },
    description: "Look at the photo currently shown in the listing's gallery.", inputSchema: none },

  // ---- header ----
  { name: "click_logo", title: "Click logo", page: "any",
    description: "Click the KleinKram logo in the header. It switches between the marketplace and the KleinKramAI page for agents.", inputSchema: none },

  // ---- search bar ----
  { name: "type_search", title: "Type in search field", page: "results",
    description: "Replace the text in the search field (\"Suchbegriff\"). Does not search yet: click the search button afterwards.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "type_location", title: "Type in location field", page: "results",
    description: "Replace the text in the location field next to the search field (default \"München\").",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "click_search", title: "Click \"Finden\"", page: "results",
    description: "Click the \"Finden\" button: runs the search for the text in the search field and shows page 1.", inputSchema: none },
  { name: "click_category_chip", title: "Click category chip", page: "results",
    description: "Click one of the category chips below the search bar. Puts the category into the search field and searches.",
    inputSchema: { type: "object", properties: { category: { type: "string", enum: CATEGORIES } }, required: ["category"] } },

  // ---- filter sidebar ----
  { name: "click_sidebar_category", title: "Click sidebar category", page: "results",
    description: "Click a category in the \"Kategorien\" box of the filter sidebar (shows the result count per category).",
    inputSchema: { type: "object", properties: { category: { type: "string", enum: CATEGORIES } }, required: ["category"] } },
  { name: "type_price_from", title: "Type price from", page: "results",
    description: "Type into the sidebar's \"Preis von\" field (EUR). Takes effect when \"Filter anwenden\" is clicked. Empty string clears it.",
    inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } },
  { name: "type_price_to", title: "Type price to", page: "results",
    description: "Type into the sidebar's \"Preis bis\" field (EUR). Takes effect when \"Filter anwenden\" is clicked. Empty string clears it.",
    inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } },
  { name: "toggle_checkbox", title: "Toggle sidebar checkbox", page: "results",
    description: "Tick or untick one of the sidebar checkboxes: Anbieter (Privat, Gewerblich) and Versand (Versand möglich, Nur Abholung).",
    inputSchema: { type: "object", properties: { checkbox: { type: "string", enum: ["Privat", "Gewerblich", "Versand möglich", "Nur Abholung"] }, checked: { type: "boolean" } }, required: ["checkbox", "checked"] } },
  { name: "select_radius", title: "Select radius", page: "results",
    description: "Choose an option in the sidebar's \"Umkreis\" dropdown.",
    inputSchema: { type: "object", properties: { option: { type: "string", enum: ["Ganzer Ort", "+ 5 km", "+ 10 km", "+ 50 km"] } }, required: ["option"] } },
  { name: "click_apply_filters", title: "Click \"Filter anwenden\"", page: "results",
    description: "Click the \"Filter anwenden\" button at the bottom of the sidebar.", inputSchema: none },

  // ---- result list ----
  { name: "click_result", title: "Click result", page: "results",
    description: "Click a row in the result list to open that listing's page.",
    inputSchema: { type: "object", properties: { listing_id: { type: "string", description: "listing_id from read_page" } }, required: ["listing_id"] } },
  { name: "click_page_number", title: "Click page number", page: "results",
    description: "Click a page number in the pager below the results (25 results per page).",
    inputSchema: { type: "object", properties: { page: { type: "integer", minimum: 1 } }, required: ["page"] } },
  { name: "click_ad", title: "Click ad", page: "any",
    description: "Click an ad on the page: the banner at the top, the skyscraper at the side, or an ad between the results.",
    inputSchema: { type: "object", properties: { slot: { type: "string", enum: ["top banner", "side skyscraper", "in-feed"] } }, required: ["slot"] } },

  // ---- listing page ----
  { name: "click_back", title: "Click \"Zurück zu den Ergebnissen\"", page: "listing",
    description: "Click the back link above the listing to return to the result list.", inputSchema: none },
  { name: "click_thumbnail", title: "Click gallery thumbnail", page: "listing",
    description: "Click a thumbnail below the main photo to show that photo (1 = first).",
    inputSchema: { type: "object", properties: { index: { type: "integer", minimum: 1 } }, required: ["index"] } },
  { name: "click_write_message", title: "Click \"Nachricht schreiben\"", page: "listing",
    description: "Click the \"Nachricht schreiben\" button in the seller box. Opens the message form.", inputSchema: none },
  { name: "type_message", title: "Type message", page: "listing",
    description: "Replace the text in the message form's \"Deine Nachricht\" field. The form must be open.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "type_name", title: "Type name", page: "listing",
    description: "Replace the text in the message form's \"Dein Name\" field. The form must be open.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "click_send_message", title: "Click \"Nachricht senden\"", page: "listing", annotations: { consequentialHint: true },
    description: "Click \"Nachricht senden\": sends the message in the form to the seller.", inputSchema: none },
  { name: "click_view_on_kleinanzeigen", title: "Click \"Auf Kleinanzeigen ansehen\"", page: "listing",
    description: "Click the link to the original ad on kleinanzeigen.de. It opens in a new tab; returns its URL.", inputSchema: none },
];
