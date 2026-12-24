import type { Schema } from "effect";
import { nameOf, type Row } from "./compare.ts";

export type Known = {
  readonly id: string;
  readonly reason: string;
  readonly decision: "open" | `accepted by the ${"owner" | "coordinator"} on ${string}`;
  readonly signals: ReadonlyArray<string>;
  readonly values?: Readonly<Record<string, Schema.Json>>;
};

const automated: Known = {
  id: "K1",
  reason: "Chrome tells a page that a program controls it, because the engine starts it with a debugging pipe",
  decision: "open",
  signals: ["L2 page webdriver", "L2 cross-origin iframe webdriver"],
};

const consoleObserved: Known = {
  id: "K6",
  reason: "The executor enables the Runtime domain when it binds a tab",
  decision: "open",
  signals: ["L2 an error logged at load runs Error.prepareStackTrace", "L2 console runs Error.prepareStackTrace"],
};

type PerSystem<A> = { readonly [system in NodeJS.Platform]?: ReadonlyArray<A> };

export const knownInReadTab: PerSystem<Known> = {
  darwin: [
    automated,
    {
      id: "K2",
      reason: "A hidden target has no window frame",
      decision: "accepted by the coordinator on 2026-12-23",
      signals: ["L2 inner size", "L2 outer size"],
      values: { "L2 inner size": [1280, 720], "L2 outer size": [1280, 720] },
    },
    {
      id: "K3",
      reason: "A hidden target does not receive the page settings of the profile, neither its languages nor Do Not Track",
      decision: "accepted by the coordinator on 2026-12-23",
      signals: ["L2 cross-origin iframe languages", "L2 dedicated worker languages", "L2 languages equal accept-language", "L2 page languages"],
    },
    { id: "K4", reason: "The metrics override of the hidden target also sets the available height", decision: "open", signals: ["L2 available screen size"] },
    { id: "K5", reason: "The hidden target is created at the address of the site", decision: "open", signals: ["L1 navigation: header sec-fetch-user"] },
    consoleObserved,
  ],
  linux: [automated, consoleObserved],
};

export const knownInWindow: PerSystem<Known> = { darwin: [automated], linux: [automated] };

export const deviations = (rows: ReadonlyArray<Row>, known: ReadonlyArray<Known>) => {
  const found = new Map(rows.flatMap((row) => nameOf(row).map((name) => [name, row] as const)));
  const listed = new Set(known.flatMap(({ signals }) => signals));
  const fixed = known.flatMap(({ values }) => Object.entries(values ?? {}));
  return {
    unlisted: [...found.keys()].filter((name) => !listed.has(name)).toSorted(),
    absent: [...listed].filter((name) => !found.has(name)).toSorted(),
    otherValue: fixed.flatMap(([name, value]) => {
      const row = found.get(name);
      return row?.outcome === "differs" && !Bun.deepEquals(row.subject, value) ? [name] : [];
    }),
  };
};

export const asListed: ReturnType<typeof deviations> = { unlisted: [], absent: [], otherValue: [] };

export const notShown: PerSystem<string> = {
  darwin: [
    "The runner has a virtual display and a virtual GPU, so a real Mac's screen size, frame rate and WebGL renderer are not compared.",
    "Frames per second and the 100 ms timer are not compared on a hosted runner: runs of the same Chrome differ there by more than the tolerance of 2 frames per second and 5 ms.",
  ],
  linux: [
    "The reference, the read tab and the sign-in window each run on a private Xvfb display of 1920 x 1080, so a real desktop's screen size, available size, pixel ratio and window size are not compared.",
    "Xvfb has no GPU, so a real desktop's WebGL vendor, WebGL renderer and frame rate are not compared.",
    "Neither browser runs under Wayland or a desktop's own window manager.",
  ],
};
