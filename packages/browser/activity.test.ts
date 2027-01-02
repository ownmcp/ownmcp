import { expect, test } from "bun:test";
import { activityOf } from "./page/activity.ts";

type Step = readonly [at: number, event: "asks" | "gets" | "answers" | "ends", requestId: string, address?: string];

const passedOf = (steps: ReadonlyArray<Step>, actedAt?: number) => {
  const origin = "https://jobs.example";
  const activity = activityOf("s", "f", origin);
  for (const [now, event, requestId, address = "/poll"] of steps) {
    const url = `${origin}${address}`;
    const shared = { requestId, loaderId: "l", frameId: "f", type: "Fetch" };
    if (event === "ends") activity.hears({ method: "Network.loadingFinished", params: { requestId }, sessionId: "s" }, now);
    else if (event === "answers") activity.hears({ method: "Network.responseReceived", params: { ...shared, response: { url, status: 200, headers: {} } }, sessionId: "s" }, now);
    else activity.hears({ method: "Network.requestWillBeSent", params: { ...shared, request: { url, method: event === "asks" ? "POST" : "GET" } }, sessionId: "s" }, now);
  }
  return [...activity.renewals(new Set(["first"]), (from, until) => actedAt !== undefined && from <= actedAt && actedAt <= until)];
};

const first: ReadonlyArray<Step> = [[0, "asks", "first"], [1_000, "ends", "first"]];

test.each([
  ["passes the one that takes its place", [...first, [1_005, "asks", "next"], [2_000, "ends", "next"], [2_001, "asks", "last"]], ["first", "next", "last"]],
  ["passes the one that comes before the end of its answer", [[0, "asks", "first"], [1_000, "answers", "first"], [1_005, "asks", "next"], [1_006, "ends", "first"]], ["first", "next"]],
  ["passes the one that comes after a long answer", [[0, "asks", "first"], [1_000, "answers", "first"], [2_000, "ends", "first"], [2_005, "asks", "next"]], ["first", "next"]],
  ["holds up one beside it", [[0, "asks", "first"], [500, "asks", "check"], [1_000, "ends", "first"]], ["first"]],
  ["holds up a second one after it", [...first, [1_005, "asks", "next"], [1_006, "asks", "check"]], ["first", "next"]],
  ["holds up a later one", [...first, [1_400, "asks", "check"]], ["first"]],
  ["holds up one to another address", [...first, [1_005, "asks", "check", "/check"]], ["first"]],
  ["holds up one that only reads", [...first, [1_005, "gets", "check"]], ["first"]],
] as const)("a change that a site holds open %s", (_, steps, passed) => {
  expect(passedOf(steps)).toEqual([...passed]);
});

test("a change that a site holds open holds up one that follows an answer", () => {
  expect(passedOf([...first, [1_100, "asks", "check"]], 1_050)).toEqual(["first"]);
});
