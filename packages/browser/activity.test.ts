import { expect, test } from "bun:test";
import { activityOf } from "./page/activity.ts";

type Step = readonly [at: number, event: "asks" | "gets" | "answers" | "ends", requestId: string, address?: string, body?: string | null];

const heard = (steps: ReadonlyArray<Step>) => {
  const origin = "https://jobs.example";
  const activity = activityOf("s", "f", origin);
  for (const [now, event, requestId, address = "/poll", body = ""] of steps) {
    const url = `${origin}${address}`;
    const shared = { requestId, loaderId: "l", frameId: "f", type: "Fetch" };
    if (event === "ends") activity.hears({ method: "Network.loadingFinished", params: { requestId }, sessionId: "s" }, now);
    else if (event === "answers") activity.hears({ method: "Network.responseReceived", params: { ...shared, response: { url, status: 200, headers: {} } }, sessionId: "s" }, now);
    else activity.hears({ method: "Network.requestWillBeSent", params: { ...shared, request: { url, method: event === "asks" ? "POST" : "GET", ...(body === "" ? {} : { hasPostData: true }), ...(body === "" || body === null ? {} : { postData: body }) } }, sessionId: "s" }, now);
  }
  return activity;
};

const first: ReadonlyArray<Step> = [[0, "asks", "first"], [1_000, "ends", "first"]];

test.each([
  ["passes the one that takes its place", [...first, [1_005, "asks", "next"], [2_000, "ends", "next"], [2_001, "asks", "last"]], ["first", "next", "last"]],
  ["passes the one that comes before the end of its answer", [[0, "asks", "first"], [1_000, "answers", "first"], [1_005, "asks", "next"], [1_006, "ends", "first"]], ["first", "next"]],
  ["passes the one that comes after a long answer", [[0, "asks", "first"], [1_000, "answers", "first"], [2_000, "ends", "first"], [2_005, "asks", "next"]], ["first", "next"]],
  ["passes the one that comes after a pause", [...first, [1_900, "asks", "next"]], ["first", "next"]],
  ["passes the one that counts on", [[0, "asks", "first", "/poll", "id=9"], [1_000, "ends", "first"], [1_005, "asks", "next", "/poll", "id=10"]], ["first", "next"]],
  ["holds up one that asks something else", [[0, "asks", "first", "/poll", "jobs"], [1_000, "ends", "first"], [1_005, "asks", "check", "/poll", "check"]], ["first"]],
  ["holds up one that nobody can read", [[0, "asks", "first", "/poll", null], [1_000, "ends", "first"], [1_005, "asks", "check", "/poll", null]], ["first"]],
  ["holds up one beside it", [[0, "asks", "first"], [500, "asks", "check"], [1_000, "ends", "first"]], ["first"]],
  ["holds up a second one after it", [...first, [1_005, "asks", "next"], [1_006, "asks", "check"]], ["first", "next"]],
  ["holds up a later one", [...first, [2_100, "asks", "check"]], ["first"]],
  ["holds up one to another address", [...first, [1_005, "asks", "check", "/check"]], ["first"]],
  ["holds up one that only reads", [...first, [1_005, "gets", "check"]], ["first"]],
] as const)("a change that a site holds open %s", (_, steps, passed) => {
  expect([...heard(steps).renewals(new Set(["first"]))]).toEqual([...passed]);
});

test.each([
  ["a repeated one", [[0, "gets", "a", "/beat?t=1"], [1_000, "gets", "b", "/beat?t=2"]], { all: 2, firsts: 1 }],
  ["a new one", [[0, "gets", "a", "/beat"], [1_000, "gets", "b", "/check"]], { all: 2, firsts: 2 }],
  ["ones that nobody can read", [[0, "asks", "a", "/beat", null], [1_000, "asks", "b", "/beat", null]], { all: 2, firsts: 2 }],
] as const)("a request counts as the first of its kind: %s", (_, steps, begun) => {
  expect(heard(steps).begun("l", undefined, new Set())).toEqual(begun);
});
