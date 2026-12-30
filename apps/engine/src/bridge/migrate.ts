import type { HeldState, StateChanges, StateMigration } from "@ownmcp.dev/bridge-sdk/state-format";

export const migrated = (state: StateChanges | undefined, steps: ReadonlyArray<StateMigration>, held: HeldState): HeldState | undefined => {
  if (state === undefined) return undefined;
  try {
    const next = steps.reduce((before, step) => state.migrate(step, before), held);
    return next.size > 0 && state.opens(next) ? next : undefined;
  } catch {
    return undefined;
  }
};
