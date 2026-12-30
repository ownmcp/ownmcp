import { expect, test } from "bun:test";
import { type Held, unseenIn, withList, withOpened } from "./registration-seen.ts";

const start: Held = { seen: [], listed: [], read: 0 };

test("an assistant is new until its page was open, also one from before the list of seen ones", () => {
  const listed = withList(start, ["a", "b"], 1);
  expect(unseenIn(listed)).toEqual(["a", "b"]);
  expect(unseenIn(withOpened(listed, "a"))).toEqual(["b"]);
});

test("nobody is new before the first answer", () => {
  expect(unseenIn({ ...start, seen: ["a"] })).toEqual([]);
});

test("a removed assistant leaves the list of seen ones", () => {
  expect(withList({ seen: ["a", "b"], listed: ["a", "b"], read: 1 }, ["b"], 2).seen).toEqual(["b"]);
});

test("an answer to an earlier read changes nothing after a later one", () => {
  const opened = withOpened(withList(start, ["a"], 2), "a");
  expect(withList(opened, [], 1)).toEqual(opened);
  expect(unseenIn(withList(opened, ["a"], 3))).toEqual([]);
});

test("a second visit adds nothing", () => {
  expect(withOpened({ ...start, seen: ["a"] }, "a").seen).toEqual(["a"]);
});
