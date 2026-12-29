/**
 * A watch's quick check can either ask a model, or read one typed fact out of the observation
 * with a small local model and let Sysmate's own code decide. The local path is opt-in per watch:
 * "model" keeps the behaviour Sysmate has always had.
 */
export type QuickRecipe = "model" | "disk" | "http_status" | "priority" | "stock" | "build_state";

export const QUICK_RECIPES: readonly QuickRecipe[] = [
  "model", "disk", "http_status", "priority", "stock", "build_state",
];

export const isQuickRecipe = (value: unknown): value is QuickRecipe =>
  typeof value === "string" && (QUICK_RECIPES as readonly string[]).includes(value);

/** Labels for the watch editor. "model" is the default and never changes existing watches. */
export const QUICK_RECIPE_LABELS: Record<QuickRecipe, string> = {
  model: "Ask a model",
  disk: "Read a disk percentage (90% or more)",
  http_status: "Read an HTTP status (400 or more)",
  priority: "Read a ticket priority (urgent or high)",
  stock: "Read a stock status (in stock)",
  build_state: "Read a build state (still running)",
};
