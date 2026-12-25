import type { Schema } from "effect";
import { nameOf, type Row } from "./compare.ts";

export type Known = {
  readonly id: string;
  readonly reason: string;
  readonly decision: "open" | `accepted by the ${"owner" | "coordinator"} on ${string}`;
  readonly signals: ReadonlyArray<string>;
  readonly values?: Readonly<Record<string, Schema.Json>>;
};

type PerSystem<A> = { readonly [system in NodeJS.Platform]?: ReadonlyArray<A> };

export const knownInReadTab = (screen: Schema.Json): PerSystem<Known> => ({
  darwin: [
    {
      id: "K2",
      reason: "A hidden target has no window frame. Its page has the size of the screen, as in a Chrome in full screen",
      decision: "accepted by the coordinator on 2026-12-24",
      signals: ["L2 inner size", "L2 outer size"],
      values: { "L2 inner size": screen, "L2 outer size": screen },
    },
    {
      id: "K3",
      reason:
        "A hidden target does not receive the page settings of the profile, neither its languages nor Do Not Track. Two ways out are measured and worse. The acceptLanguage override of the debugging protocol, set on the page, its frames and its workers, moves accept-language in the header order of each request (stickerdaniel/probes-tmp run 51661736551). A real window in a hidden Chrome shows itself to the person as soon as it opens (run 51663260272)",
      decision: "accepted by the coordinator on 2026-12-24",
      signals: ["L2 cross-origin iframe languages", "L2 dedicated worker languages", "L2 languages equal accept-language", "L2 page languages"],
    },
  ],
});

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
