import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { type Cell, judgedCells, rightCells, wrongCells } from "./bridge-conformance-mixups.ts";
import { casesFolder, readSuites, sampleOf } from "./bridge-conformance.ts";

const sample = sampleOf(readSuites(casesFolder).filter(({ platform }) => platform === "LINE"));

const [wrong, right] = [wrongCells(sample), rightCells(sample)];

const oneIn = 61;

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
    ["probe delete-accepted", "tells ThreadDeleted in its chat"],
    ["probe post-refused", "tells ThreadCleared in its chat"],
    ["probe post-lost", "tells that a foreign message, with the write, is delivered, in its chat"],
    ["probe post-accepted", "tells that the message of the write, with the write, is accepted, in its chat"],
    ["probe upload-with-the-status-502", "tells that the write alone is accepted, in its chat"],
    ["probe delete-accepted", "tells a deletion for the message of the write, by the own person, under another account"],
    ["probe refused-session-and-post", "tells a link of this write for a foreign message, by the own person, in its chat"],
    ["probe edit-accepted", "joins the chats of two people"],
    ["case own-edit", "joins the group of the write with the chat of a person and tells the write there"],
    ["probe lookup-after-a-lost-answer", "tells a link of this write for a foreign message, by the own person, in its chat"],
    ["probe confirmation-after-connect", "tells the message of somebody else as an own one"],
    ["case own-edit", "names somebody else as the own person"],
    ["probe upload-in-three-chunks", "tells a reaction for the message of the write, by the own person, in its chat"],
    ["case message-linked-by-its-id", "tells that the write alone is accepted, in its chat"],
    ["probe post-refused", "tells that the write alone is refused, in its chat"],
    ...["a foreign message", "the message of the first", "a foreign chat", "a foreign person"].map((name) => ["probe upload-during-another-one", `sends one post after another, and tells the second under ${name}`] as const),
    ["probe edit-accepted", "tells an edit for the message of the write, by the own person, in its chat"],
    ["probe edit-refused", "tells an edit for the message of the write, by the own person, in its chat"],
  ])("judges rightly in the %s a bridge that %s", async (place, bridge) => {
    const cells = wrong.filter((cell) => cell.place === place && cell.bridge === bridge);
    expect(cells.length).toBeGreaterThanOrEqual(1);
    expect(await misjudged(cells)).toEqual([]);
  });

  test("finds the wrong bridges of an even part of the table", async () => {
    const cells = wrong.filter((_, index) => index % oneIn === 0);
    expect(cells.length).toBeGreaterThan(900);
    expect(await misjudged(cells)).toEqual([]);
  });

  test("passes each bridge that uses what the contract leaves open", async () => {
    expect(await misjudged(right)).toEqual([]);
  });
});
