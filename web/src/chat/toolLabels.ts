export const TOOL_LABELS: Record<string, string> = {
  search_restaurants: "Searching restaurants",
  get_menu: "Reading the menu",
  search_dishes: "Searching dishes",
  add_to_cart: "Updating your cart",
  view_cart: "Looking at your cart",
  preview_order: "Preparing your order",
  place_order: "Placing your order",
  track_order: "Checking your order",
  cancel_order: "Preparing a cancellation",
};
export const toolLabel = (tool: string) => TOOL_LABELS[tool] ?? tool.replace(/_/g, " ");

/** The eight tools Genie and any other assistant share at /mcp. */
export const MCP_TOOLS = ["search_restaurants", "get_menu", "view_cart", "add_to_cart", "preview_order", "place_order", "track_order", "cancel_order"] as const;
