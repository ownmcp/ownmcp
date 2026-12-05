import { describe, expect, test } from "bun:test";
import { answered, clock, observed, recoveryRow } from "./recovery.ts";
import type { EngineState } from "./shell.ts";

const state = (phase: string, episode = 1, since = Date.UTC(2026, 11, 3, 14, 10)): EngineState => ({ phase, since, episode, version: "0.1.0" });
const time = () => "14:10";

describe("the stopped-engine row in Settings", () => {
  test("a stopped engine shows its version, its stop time and an enabled restart", () => {
    expect(recoveryRow(state("stopped"), {}, time)).toEqual({ title: "OwnMCP 0.1.0", sentence: "The engine stopped at 14:10", action: "ready", failed: false });
  });

  test("a pause blocks the restart and says why", () => {
    expect(recoveryRow(state("paused"), { pending: 1 }, time)).toEqual({
      title: "OwnMCP 0.1.0",
      sentence: "An update is installing. Restart returns when it finishes.",
      action: "blocked",
      failed: false,
    });
  });

  test("a running, starting or stopping engine shows no row", () => {
    for (const phase of ["running", "starting", "restarting", "stopping"]) expect(recoveryRow(state(phase), {}, time)).toBeUndefined();
  });

  test("a restart waits only while its own stop is the one shown", () => {
    expect(recoveryRow(state("stopped", 1), { pending: 1 }, time)?.action).toBe("pending");
    expect(recoveryRow(state("stopped", 2), { pending: 1 }, time)?.action).toBe("ready");
  });

  test("a refusal for the shown stop clears the wait and shows the failure", () => {
    const after = answered({ pending: 1 }, 1, false);
    expect(recoveryRow(state("stopped", 1), after, time)).toMatchObject({ action: "ready", failed: true });
    expect(recoveryRow(state("stopped", 2), after, time)).toMatchObject({ action: "ready", failed: false });
  });

  test("a reply for an earlier stop leaves a newer attempt alone", () => {
    expect(answered({ pending: 2 }, 1, false)).toEqual({ pending: 2 });
    expect(answered({ pending: 2 }, 1, true)).toEqual({ pending: 2 });
  });

  test("a new stop that arrives before the accepted reply leaves the new row enabled", () => {
    const restart = answered({ pending: 1 }, 1, true);
    expect(recoveryRow(state("stopped", 2), restart, time)?.action).toBe("ready");
  });

  test("a pending restart ends when the engine leaves its stop, and a late reply then changes nothing", () => {
    const left = observed({ pending: 1 }, state("starting", 1));
    expect(left).toEqual({});
    expect(answered(left, 1, false)).toEqual({});
    expect(observed({ pending: 1 }, state("stopped", 2))).toEqual({});
    expect(observed({ pending: 1 }, state("stopped", 1))).toEqual({ pending: 1 });
  });

  test("the stop time reads as hours and minutes on a 24 hour clock", () => {
    expect(clock(new Date(2026, 11, 3, 14, 10).getTime())).toBe("14:10");
  });
});
