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

/**
 * Repeated successful steps of the same kind are shown once with a count. A step that is running or
 * failed is always shown on its own, so a problem is never folded away.
 */
export function groupTools<T extends { key: number; tool: string; state: "running" | "ok" | "failed"; empty?: boolean }>(tools: T[]) {
  const groups: (T & { count: number })[] = [];
  for (const tool of tools) {
    const last = groups.at(-1);
    if (last && tool.state === "ok" && last.state === "ok" && last.tool === tool.tool && !tool.empty && !last.empty) last.count++;
    else groups.push({ ...tool, count: 1 });
  }
  return groups;
}
