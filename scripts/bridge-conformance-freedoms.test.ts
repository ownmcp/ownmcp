import { expect, test } from "bun:test";
import { Effect } from "effect";
import { judgedCells, rightCells } from "./bridge-conformance-mixups.ts";
import { casesFolder, readSuites, sampleOf } from "./bridge-conformance.ts";

const sample = sampleOf(readSuites(casesFolder).filter(({ platform }) => platform === "LINE"));

const oneIn = 3;

const places = ["probe upload-during-another-one", "probe two-posts-at-once", "probe events-in-two-chats", "case own-edit", "case own-post-without-a-time"];

test("the check passes each bridge that uses what the contract leaves open", async () => {
  const cells = rightCells(sample);
  const chosen = [...Map.groupBy(cells, ({ bridge }) => bridge).values()].flatMap((ofOne) => ofOne.filter(({ place }, index) => index % oneIn === 0 || places.includes(place)));
  expect(chosen.length).toBeGreaterThan(300);
  expect((await Effect.runPromise(judgedCells(chosen))).filter(({ isRight }) => !isRight)).toEqual([]);
});
