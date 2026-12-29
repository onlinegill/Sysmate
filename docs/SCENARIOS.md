# Watch scenarios: one ground truth

`WATCH_SCENARIOS` in `packages/contracts/src/scenarios.ts` is the list of what Sysmate watches
are for, written as **When …, then …** pairs. One entry drives three things at once:

| Where | How |
|---|---|
| Watch editor starters | `apps/web/src/watches-view.tsx` maps each entry to a button that fills the form. Nothing runs until the owner saves it. |
| Scored behaviour test | `apps/server/test/watch-scenarios.test.ts` replays each entry's answer sequence through `watchDecision` and asserts the watch fired once, or stayed quiet. |
| This document | The list below is generated from the same fields, so docs cannot drift from what is offered and tested. |

The test judges only **what a correct watch does** — fire once, or stay quiet across a near
miss — never which model, tool or channel it would use. Shapes that should be tested but not
shown (a single lucky answer, a confirmation window, a job that never ends) live in the test
file as `TEST_CASES`, so adding a case there cannot change what owners are offered.

The pure decision lives in `apps/server/src/watch-decision.ts`, and "did the observation
change?" in `apps/server/src/change-detect.ts`. Both are deliberately free of the database and
the model, so the suite runs without Postgres or a model server.

## The cases

| When | Then | Source | Acts when | Expect |
|---|---|---|---|---|
| a website goes down | tell me | page | answer turns YES | fire |
| an item is back in stock | tell me once | page | answer turns YES | fire |
| the price drops below earlier checks | tell me | page | answer turns YES | fire |
| a page's main content changes | tell me | page | answer turns YES | fire |
| an overnight job finishes | tell me once | page | answer turns NO | fire |
| a disk is nearly full | tell me | tool | answer turns YES | quiet (near miss) |
| a new urgent ticket arrives | tell me | tool | answer turns YES | fire |
| a named person emails me | tell me | bot | answer turns YES | quiet (near miss) |

## Adding a case

1. Add one entry to `WATCH_SCENARIOS` with an `id`, the `label`/`name`/`condition` and source
   fields the editor needs, a plain-language `when`/`then`, an `answers` sequence, the
   `confirmations` count, and `expect: "fire" | "silent"`.
2. Run `pnpm -r build` and the scenario test. The starter button, the test and this document
   now all describe the new case.
3. For a shape that should be tested but never offered (a false alarm, a missed ending), add it
   to `TEST_CASES` in the test file instead.

This follows the reasonable reading of a pattern used by other agent systems: a single list of
intended behaviour feeding tests, onboarding and documentation, so use cases cannot be shown
without being tested, or tested without being documented.
