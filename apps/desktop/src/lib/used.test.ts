import { describe, expect, test } from "bun:test";
import { usedAgo } from "./used.ts";

const now = new Date("2026-12-05T12:00:00Z");

const before = (seconds: number) => new Date(now.getTime() - seconds * 1000);

describe("the last use of an assistant", () => {
  test.each([
    ["no use", undefined, "Not used yet"],
    ["a use 20 seconds ago", before(20), "Used this minute"],
    ["a use 2 minutes ago", before(130), "Used 2 minutes ago"],
    ["a use 3 hours ago", before(3 * 3600 + 5), "Used 3 hours ago"],
    ["a use 30 hours ago", before(30 * 3600), "Used yesterday"],
    ["a use 10 days ago", before(10 * 24 * 3600), "Used last week"],
    ["a use in the future", new Date(now.getTime() + 5000), "Used this minute"],
  ])("reads %s", (_, usedAt, text) => {
    expect(usedAgo(usedAt, now)).toBe(text);
  });
});
