import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { run, scratch } from "../harness.ts";
import { onEnd } from "./harness.ts";
import type { Timing } from "../../src/tailscale-route/serve/host.ts";
import { closeSwitched, endsInTime, savedAt, switchedAt } from "./switched.ts";
import { listenersLeft, mappingsLeft, nextOf, statusOn } from "./tailscale.ts";

afterEach(closeSwitched);

const sealable = process.platform !== "win32" && process.getuid?.() !== 0;

const savedOn = (root: string): unknown => JSON.parse(readFileSync(savedAt(root), "utf8")).on;

const sealed = async (waits: Partial<Timing> = {}) => {
  const root = scratch("switch-sealed");
  const engine = await switchedAt({ root, host: { waits } });
  const { own } = await engine.ready();
  const unsealed = () => chmodSync(root, 0o700);
  onEnd(async () => unsealed());
  chmodSync(root, 0o500);
  return { root, engine, own, unsealed };
};

describe.skipIf(!sealable)("a switch-off that cannot be saved", () => {
  test("closes the route, says that the choice is unsaved, and saves it by itself later", async () => {
    const { root, engine, own, unsealed } = await sealed();
    const first = await engine.turn(false);
    const closed = { address: await statusOn(own), listeners: await listenersLeft(), mappings: await mappingsLeft(engine.tailscale) };
    const second = await engine.turn(false);
    const on = await engine.turn(true).then(
      () => "switched",
      (error: unknown) => error,
    );
    const shown = await engine.show();
    const outcomes = (await engine.attempts()).slice(0, 3).map(({ outcome }) => outcome);
    const before = savedOn(root);
    unsealed();
    const later = await engine.reaches("off");
    const unsaved = [false, "off_unsaved", nextOf("off_unsaved")];
    expect({ told: [first, second, shown].map((each) => [each.on, each.state, each.next]), closed, on, outcomes, before, later: later.on, after: savedOn(root) }).toEqual({
      told: [unsaved, unsaved, unsaved],
      closed: { address: "refused", listeners: [], mappings: {} },
      on: expect.objectContaining({ _tag: "NotSaved" }),
      outcomes: [{ kind: "failed", error: "NotSaved" }, { kind: "returned", state: "off_unsaved" }, { kind: "returned", state: "off_unsaved" }],
      before: true,
      later: false,
      after: false,
    });
  });

  test("opens the route again after a restart that comes before the save", async () => {
    const { root, engine, unsealed } = await sealed({ saveEvery: "10 minutes" });
    const { state } = await engine.turn(false);
    await engine.stop();
    unsealed();
    const next = await switchedAt({ root, tailscale: engine.tailscale, time: engine.time });
    expect({ state, after: (await next.reaches("ready", "off")).state }).toEqual({ state: "off_unsaved", after: "ready" });
  });

  test("is saved by the stop of the engine once it can be, and the route stays closed after the restart", async () => {
    const { root, engine, unsealed } = await sealed({ saveEvery: "10 minutes" });
    const { state } = await engine.turn(false);
    unsealed();
    await engine.stop();
    const saved = savedOn(root);
    const next = await switchedAt({ root, tailscale: engine.tailscale, time: engine.time });
    expect({ state, saved, after: (await next.reaches("ready", "off")).state }).toEqual({ state: "off_unsaved", saved: false, after: "off" });
  });

  test.each([
    ["by the stop", "10 minutes"],
    ["before the stop", "1 second"],
  ] as const)("holds up no stop of the engine with a save that is started %s and never ends", async (_, saveEvery) => {
    const { root, engine, unsealed } = await sealed({ saveEvery });
    const { state } = await engine.turn(false);
    const staged = `${savedAt(root)}.${process.pid}.tmp`;
    unsealed();
    await run(["mkfifo", staged]);
    if (saveEvery === "1 second") await Bun.sleep(1_500);
    const inTime = await endsInTime(engine.stopAlone);
    const saved = savedOn(root);
    const written: unknown = JSON.parse(await readFile(staged, "utf8"));
    expect({ state, inTime, saved, written }).toEqual({ state: "off_unsaved", inTime: true, saved: true, written: expect.objectContaining({ on: false }) });
  });

  test("is forgotten by a later switch-on", async () => {
    const { root, engine, unsealed } = await sealed({ saveEvery: "1 second" });
    await engine.turn(false);
    unsealed();
    const { shown } = await engine.ready();
    await Bun.sleep(1_500);
    const later = await engine.show();
    expect({ shown: [shown.on, shown.state], later: [later.on, later.state], saved: savedOn(root) }).toEqual({ shown: [true, "ready"], later: [true, "ready"], saved: true });
  });
});
