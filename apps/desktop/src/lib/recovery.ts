import type { EngineState } from "./shell.ts";

export type Restart = { readonly pending?: number; readonly refused?: number };

export type Row = {
  readonly title: string;
  readonly sentence: string;
  readonly action: "ready" | "pending" | "blocked";
  readonly failed: boolean;
};

export const updating = "An update is installing.";

export const clock = (since: number) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(since);

export const recoveryRow = (state: EngineState, restart: Restart, time: (since: number) => string = clock): Row | undefined => {
  const title = `OwnMCP ${state.version}`;
  if (state.phase === "paused") return { title, sentence: `${updating} Restart returns when it finishes.`, action: "blocked", failed: false };
  if (state.phase !== "stopped") return undefined;
  return {
    title,
    sentence: `The engine stopped at ${time(state.since)}`,
    action: restart.pending === state.episode ? "pending" : "ready",
    failed: restart.refused === state.episode,
  };
};

export const answered = (restart: Restart, episode: number, accepted: boolean): Restart =>
  restart.pending !== episode ? restart : accepted ? { pending: episode } : { refused: episode };

export const observed = (restart: Restart, state: EngineState): Restart =>
  restart.pending !== undefined && (state.phase !== "stopped" || state.episode !== restart.pending) ? {} : restart;
