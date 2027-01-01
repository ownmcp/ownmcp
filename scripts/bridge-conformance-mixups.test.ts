import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { type Cell, judgedCells, rightCells, wrongCells } from "./bridge-conformance-mixups.ts";
import { casesFolder, readSuites, sampleOf } from "./bridge-conformance.ts";

const sample = sampleOf(readSuites(casesFolder).filter(({ platform }) => platform === "LINE"));

const [wrong, right] = [wrongCells(sample), rightCells(sample)];

const oneIn = 17;

const misjudged = async (cells: ReadonlyArray<Cell>) => (await Effect.runPromise(judgedCells(cells))).filter(({ isRight }) => !isRight);

describe.concurrent("the check", () => {
  test.each([
    ["case own-edit", "joins the message of the write with a foreign one and tells the write there"],
    ["case own-post-that-expires", "joins the chat of the write with a foreign one and tells the write there"],
    ["case own-edit-without-a-time", "joins two foreign people"],
    ["probe upload-in-three-chunks", "tells a message for a message that nobody has, by somebody else, in its chat"],
    ["probe upload-in-three-chunks", "tells a link of an unknown write for a foreign message, by the own person, in its chat"],
    ["probe upload-again-after-its-answer", "tells a link of this write for the message of the write, by the own person, in its chat"],
    ["probe upload-with-the-status-502", "tells a message for a message that nobody has, by the own person, in its chat"],
    ["probe upload-with-a-lost-answer", "tells a message for a message that nobody has, by the own person, in its chat"],
    ["probe post-cut", "tells a message for a message that nobody has, by the own person, in its chat"],
    ["probe edit-accepted", "tells an edit for the message of the write, by the own person, in its chat"],
    ["probe edit-refused", "tells an edit for the message of the write, by the own person, in its chat"],
  ])("judges rightly in the %s a bridge that %s", async (place, bridge) => {
    const cells = wrong.filter((cell) => cell.place === place && cell.bridge === bridge);
    expect(cells.length).toBeGreaterThanOrEqual(3);
    expect(await misjudged(cells)).toEqual([]);
  });

  test("finds each bridge that mixes up two people, two chats or two messages", async () => {
    const cells = wrong.filter((_, index) => index % oneIn === 0);
    expect(cells.length).toBeGreaterThan(800);
    expect(await misjudged(cells)).toEqual([]);
  });

  test("passes each bridge that uses what the contract leaves open", async () => {
    expect(await misjudged(right)).toEqual([]);
  });
});
