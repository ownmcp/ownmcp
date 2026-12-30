import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorMeta, toToolResult } from "@ownmcp.dev/contracts/errors";
import { Effect, Layer, Result } from "effect";
import { TestClock } from "effect/testing";
import type { Admission, Budget, Journal } from "./journal.ts";
import { catalogErrorOf } from "./refusals.ts";
import { layerZones } from "./schedule.ts";
import { readOf, withJournal } from "./test/journal-store.ts";
import { budgetIn, type Limits } from "./windows.ts";

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-windows-test-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const at = (iso: string) => Date.parse(iso);

const admitted = (journal: Journal, budget: Budget, admission: Admission) =>
  Effect.map(Effect.result(journal.admit(budget, admission)), (result) => {
    if (Result.isSuccess(result)) return result.success._tag;
    const { _tag } = result.failure;
    if (_tag !== "LimitReached" && _tag !== "ShareExpired" && _tag !== "CoolingDown" && _tag !== "IntentConflict" && _tag !== "RepeatInvalid") return _tag;
    const meta = toToolResult(catalogErrorOf(result.failure))._meta[errorMeta];
    return meta.nextAction.kind === "wait_until" ? `${meta.class} until ${meta.nextAction.until}` : meta.class;
  });

const timeline = (limits: Limits, steps: ReadonlyArray<readonly [string, Admission]>) =>
  scratch((file) =>
    Effect.runPromise(
      withJournal(
        file,
        (journal) =>
          Effect.gen(function* () {
            const budget = yield* budgetIn("Europe/Berlin", limits);
            const seen: string[] = [];
            for (const [instant, admission] of steps) {
              yield* TestClock.setTime(at(instant));
              seen.push(yield* admitted(journal, budget, admission));
            }
            return seen;
          }),
        { generation: "fresh" },
      ).pipe(Effect.provide(Layer.mergeAll(layerZones, TestClock.layer()))),
    ),
  );

describe("journal windows from the time-zone service", () => {
  test("the day window starts at local midnight and lasts 23 hours on the day Berlin moves its clocks forward", async () => {
    const read = readOf();
    expect(
      await timeline({ classLimit: 10, classPeriod: "utcDay", routeLimit: 10, dayLimit: 1 }, [
        ["2027-03-27T22:59:00.000Z", read],
        ["2027-03-27T23:00:00.000Z", read],
        ["2027-03-28T21:59:00.000Z", read],
        ["2027-03-28T22:00:00.000Z", read],
      ]),
    ).toEqual(["Claimed", "Claimed", "RateLimited until 2027-03-28T22:00:00.000Z", "Claimed"]);
  });

  test("the class window is the UTC day or the UTC week from Monday, so admissions at 10:59 and 11:00 Berlin time share one class counter", async () => {
    const read = readOf();
    const daily = await timeline({ classLimit: 1, classPeriod: "utcDay", routeLimit: 10, dayLimit: 100 }, [
      ["2026-12-10T09:59:00.000Z", read],
      ["2026-12-10T10:00:00.000Z", read],
      ["2026-12-11T00:00:00.000Z", read],
    ]);
    const weekly = await timeline({ classLimit: 1, classPeriod: "utcWeek", routeLimit: 10, dayLimit: 100 }, [
      ["2026-12-13T23:59:00.000Z", read],
      ["2026-12-14T00:00:00.000Z", read],
      ["2026-12-17T12:00:00.000Z", read],
    ]);
    expect({ daily, weekly }).toEqual({
      daily: ["Claimed", "RateLimited until 2026-12-11T00:00:00.000Z", "Claimed"],
      weekly: ["Claimed", "Claimed", "RateLimited until 2026-12-21T00:00:00.000Z"],
    });
  });
});
