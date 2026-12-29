import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isQuickRecipe, QUICK_RECIPES } from "@sysmate/contracts";
import { NeedleExtractor, RECIPES } from "../src/needle.js";

describe("local quick-check recipes", () => {
  test("every non-model quick recipe has a definition", () => {
    assert.deepEqual(Object.keys(RECIPES).sort(), QUICK_RECIPES.filter((r) => r !== "model").sort());
    assert.equal(isQuickRecipe("model"), true);
    assert.equal(isQuickRecipe("made-up"), false);
    assert.equal(isQuickRecipe(undefined), false);
  });

  test("disk: 90% or more is true, below is false, missing falls back", () => {
    assert.equal(RECIPES.disk.decide({ disk_percent: 91 }), true);
    assert.equal(RECIPES.disk.decide({ disk_percent: 90 }), true);
    assert.equal(RECIPES.disk.decide({ disk_percent: 42 }), false);
    assert.equal(RECIPES.disk.decide({}), null);
    assert.equal(RECIPES.disk.decide({ disk_percent: "91" }), null);
    assert.equal(RECIPES.disk.decide({ disk_percent: Number.NaN }), null);
  });

  test("http status: 400+ is true, 2xx is false, missing falls back", () => {
    assert.equal(RECIPES.http_status.decide({ status_code: 503 }), true);
    assert.equal(RECIPES.http_status.decide({ status_code: 404 }), true);
    assert.equal(RECIPES.http_status.decide({ status_code: 200 }), false);
    assert.equal(RECIPES.http_status.decide({}), null);
  });

  test("priority: urgent and high are true, low is false, unknown falls back", () => {
    assert.equal(RECIPES.priority.decide({ priority: "urgent" }), true);
    assert.equal(RECIPES.priority.decide({ priority: "HIGH" }), true);
    assert.equal(RECIPES.priority.decide({ priority: "low" }), false);
    assert.equal(RECIPES.priority.decide({ priority: "medium" }), null);
    assert.equal(RECIPES.priority.decide({}), null);
  });

  test("stock: in stock is true, out of stock is false, unknown falls back", () => {
    assert.equal(RECIPES.stock.decide({ availability: "In stock" }), true);
    assert.equal(RECIPES.stock.decide({ availability: "Available to buy" }), true);
    assert.equal(RECIPES.stock.decide({ availability: "Sold out" }), false);
    assert.equal(RECIPES.stock.decide({ availability: "Out of stock" }), false);
    assert.equal(RECIPES.stock.decide({ availability: "Back soon" }), null);
    assert.equal(RECIPES.stock.decide({}), null);
  });

  test("build state: running is true, complete is false, unknown falls back", () => {
    assert.equal(RECIPES.build_state.decide({ state: "running" }), true);
    assert.equal(RECIPES.build_state.decide({ state: "in progress" }), true);
    assert.equal(RECIPES.build_state.decide({ state: "complete" }), false);
    assert.equal(RECIPES.build_state.decide({}), null);
  });
});

describe("NeedleExtractor fallback", () => {
  test("no runtime configured: unavailable and never decides", async () => {
    const extractor = new NeedleExtractor(undefined);
    assert.equal(extractor.available, false);
    assert.equal(await extractor.decide("disk", "91% used"), null);
  });

  test("runtime files missing: unavailable and never decides", async () => {
    const extractor = new NeedleExtractor({ cli: "/no/such/cactus", weights: "/no/such/needle3.cact" });
    assert.equal(extractor.available, false);
    assert.equal(await extractor.decide("disk", "91% used"), null);
  });

  test("the model recipe never invokes the local runtime", async () => {
    const extractor = new NeedleExtractor({ cli: "/no/such/cactus", weights: "/no/such/needle3.cact" });
    assert.equal(await extractor.decide("model", "91% used"), null);
  });
});
