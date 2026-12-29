/**
 * The pure decision a watch makes at one check, kept apart from the database and the model so
 * the scenario ground truth can score it. `answers` ends with the answer from this check;
 * earlier entries are the notebook, oldest first.
 */
export type WatchVerdict = {
  /** The answer has held for enough checks in a row. */
  held: boolean;
  /** It just became confirmed: fire now, and not again while it stays confirmed. */
  turned: boolean;
  /** Consecutive agreeing checks seen, capped at `needed`. */
  streak: number;
  needed: number;
  reason: "turned" | "already fired" | "confirming";
};

export const watchDecision = (
  target: boolean,
  answers: boolean[],
  confirmations: number,
  limit: number,
): WatchVerdict => {
  const needed = Math.min(Math.max(Math.trunc(confirmations) || 1, 1), Math.max(limit, 1));
  const streakOf = (list: boolean[]): number => {
    let streak = 0;
    for (let i = list.length - 1; i >= 0 && list[i] === target; i--) streak++;
    return streak;
  };
  const streak = streakOf(answers);
  const held = streak >= needed;
  // Comparing the raw last answer would never fire with confirmations > 1: by the time the
  // streak is complete the previous answer is already the target. The transition is into the
  // *confirmed* state, so compare the streak before this check against the one now.
  const previouslyHeld = streakOf(answers.slice(0, -1)) >= needed;
  const turned = held && !previouslyHeld;
  return {
    held,
    turned,
    needed,
    streak: Math.min(streak, needed),
    reason: turned ? "turned" : held ? "already fired" : "confirming",
  };
};
