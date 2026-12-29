import type { QuickRecipe } from "./needle.js";

/**
 * The ground truth for watches: what Sysmate watches are for, as "When …, then …" pairs.
 *
 * One list drives three things, so a use case added here is offered, tested and documented at
 * once: the starter buttons in the watch editor, the scored scenario test
 * (apps/server/test/watch-scenarios.test.ts), and docs/SCENARIOS.md. Extra shapes that should
 * be tested but never shown (near misses, confirmation windows) live in that test as TEST_CASES.
 */

export type WatchScenario = {
  id: string;
  /** The starter button's label. */
  label: string;
  /** Plain-language "when" and "then", for the docs and test reports. */
  when: string;
  then: string;
  /** Fields the starter fills into the editor. */
  name: string;
  condition: string;
  source: "page" | "tool" | "bot";
  intervalMinutes: number;
  fireWhen: "yes" | "no";
  stopOnFire: boolean;
  /** YES/NO answers a correct watch would give on successive checks. */
  answers: boolean[];
  /** How many agreeing checks the watch waits for. */
  confirmations: number;
  /** Whether a correct watch fires exactly once across `answers`. */
  expect: "fire" | "silent";
  /** The quick check the starter offers. Reasoning-shaped cases keep "model". */
  quickRecipe: QuickRecipe;
};

export const WATCH_SCENARIOS: WatchScenario[] = [
  {
    id: "website_down", label: "A website is down", when: "a website goes down", then: "tell me",
    name: "Website down", source: "page", intervalMinutes: 5, fireWhen: "yes", stopOnFire: false,
    condition: "Is this website down, showing an error page, or missing its normal content?",
    answers: [false, false, true, true, true], confirmations: 1, expect: "fire", quickRecipe: "http_status",
  },
  {
    id: "back_in_stock", label: "Back in stock", when: "an item is back in stock", then: "tell me once",
    name: "Back in stock", source: "page", intervalMinutes: 60, fireWhen: "yes", stopOnFire: true,
    condition: "Is the item in stock and available to buy? In your note give the price.",
    answers: [false, true, true], confirmations: 1, expect: "fire", quickRecipe: "stock",
  },
  {
    id: "price_drops", label: "Price drops", when: "the price drops below earlier checks", then: "tell me",
    name: "Price drop", source: "page", intervalMinutes: 60, fireWhen: "yes", stopOnFire: false,
    condition: "Is the price lower than at the earlier checks? In your note give the current price.",
    answers: [false, true, true], confirmations: 1, expect: "fire", quickRecipe: "model",
  },
  {
    id: "page_changed", label: "A page changed", when: "a page's main content changes", then: "tell me",
    name: "Page changed", source: "page", intervalMinutes: 60, fireWhen: "yes", stopOnFire: false,
    condition: "Has the main content changed in a way that matters since the earlier checks (not dates, ads or counters)? In your note say what changed.",
    answers: [false, true, true], confirmations: 1, expect: "fire", quickRecipe: "model",
  },
  {
    id: "finishes", label: "Tell me when it finishes", when: "an overnight job finishes", then: "tell me once",
    name: "Finished", source: "page", intervalMinutes: 5, fireWhen: "no", stopOnFire: true,
    condition: "Is the job still running or in progress? In your note give how far along it is.",
    answers: [true, true, false, false], confirmations: 1, expect: "fire", quickRecipe: "build_state",
  },
  {
    id: "disk_full", label: "Disk nearly full", when: "a disk is nearly full", then: "tell me",
    name: "Disk nearly full", source: "tool", intervalMinutes: 30, fireWhen: "yes", stopOnFire: false,
    condition: "Is any disk at 90% or more? In your note name the server and the disk use.",
    // A near miss: everything stays healthy, so staying quiet is the right answer.
    answers: [false, false, false], confirmations: 1, expect: "silent", quickRecipe: "disk",
  },
  {
    id: "urgent_ticket", label: "New urgent ticket", when: "a new urgent ticket arrives", then: "tell me",
    name: "New urgent ticket", source: "tool", intervalMinutes: 15, fireWhen: "yes", stopOnFire: false,
    condition: "Is there an urgent or high-priority ticket that was not in the earlier checks? In your note give its number and subject.",
    answers: [false, true, true], confirmations: 1, expect: "fire", quickRecipe: "priority",
  },
  {
    id: "email_from", label: "Email from someone", when: "a named person emails me", then: "tell me",
    name: "Email from …", source: "bot", intervalMinutes: 30, fireWhen: "yes", stopOnFire: false,
    condition: "Is there a new unread email from NAME? In your note give the subject.",
    // Another near miss: no matching email appeared.
    answers: [false, false], confirmations: 1, expect: "silent", quickRecipe: "model",
  },
];
