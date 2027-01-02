import { describe, expect, test } from "bun:test";
import { Duration, Effect } from "effect";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { Candidate, Feature } from "../fixtures/chat/case.ts";
import { probeReport } from "./bridge-conformance.ts";
import { connectProbes } from "./bridge-conformance-connect.ts";
import { endProbes } from "./bridge-conformance-end.ts";
import { fileProbes } from "./bridge-conformance-files.ts";

const counterOf = { "confirmation-after-connect": "confirmations", "download-that-is-dropped": "open downloads", "end-during-a-download": "open downloads" } as const;

const what = { confirmations: "confirmation of a message", "open downloads": "open download after FileHeld with stalls" } as const;

const probes = [...connectProbes, ...endProbes, ...fileProbes].filter(({ name }) => name in counterOf);

const uncounted: Candidate = {
  ...defaultCandidate,
  stage: (start) => Effect.map(defaultCandidate.stage(start), (stage) => ({ ...stage, count: (of) => (of === "confirmations" || of === "open downloads" ? 0 : stage.count(of)) })),
};

const reportOf = async (without: ReadonlyArray<Feature>) => {
  const { lines, failures } = await Effect.runPromise(probeReport({ ...uncounted, without }, "linked", { longest: Duration.seconds(3) }, probes));
  return { lines: lines.toSorted(), failures };
};

const linesOf = (line: (label: string, counter: keyof typeof what) => string) =>
  Object.entries(counterOf)
    .map(([name, counter]) => line(`Every platform, route linked, probe ${name}`, counter))
    .toSorted();

describe.concurrent("a counter that stays at 0", () => {
  test("fails each probe that needs it", async () => {
    const lines = linesOf((label, counter) => `FAIL ${label}: the stage counts no ${what[counter]}, so this probe sees nothing: count it, or name "${counter}" in without if the platform has none`);
    expect(await reportOf([])).toEqual({ lines, failures: 3 });
  });

  test("is not declared if the candidate says that its platform has none", async () => {
    expect(await reportOf(["confirmations", "open downloads"])).toEqual({ lines: linesOf((label, counter) => `not declared: ${label}: the candidate is without ${counter}`), failures: 0 });
  });
});
