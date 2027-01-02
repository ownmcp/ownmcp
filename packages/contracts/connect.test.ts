import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { AccountConnectRequest, AccountConnectState, SignInStep, StepPlace } from "./connect.ts";

const takes = (schema: Schema.Codec<unknown, unknown>) => {
  const decode = Schema.decodeUnknownResult(schema);
  return (value: unknown) => Result.isSuccess(decode(value));
};

const attempt = "019b6f3e-7c00-7000-8000-000000000001";

const place = { device: "other_device", destination: "Linked devices", action: "Scan the code", outcome: "This window closes by itself" };

const line = [{ text: "Tap " }, { name: "Linked devices" }];

describe("the place of a step", () => {
  test.each([
    ["one line for every phone", [{ any: line }], true],
    ["a line for each phone", [{ android: line, iphone: line }], true],
    ["a line for one phone alone", [{ android: line }], false],
    ["an empty line", [{ any: [] }], false],
    ["a word without text", [{ any: [{ text: "" }] }], false],
    ["an empty list", [], false],
  ])("with %s: %j, taken %j", (_, steps, isTaken) => {
    expect(takes(StepPlace)({ ...place, steps })).toBe(isTaken);
  });

  test("needs no list", () => {
    expect(takes(StepPlace)(place)).toBe(true);
  });
});

describe("a follow of a sign-in in steps", () => {
  test.each([
    [{ form: "follow", state: "step", step: "s-1" }, true],
    [{ form: "follow", state: "checking", step: "s-1" }, true],
    [{ form: "follow", step: "s-1" }, true],
    [{ form: "present", step: "s-1" }, true],
    [{ form: "follow", step: "" }, false],
    [{ form: "follow", step: "s".repeat(65) }, false],
    [{ form: "cancel", step: "s-1" }, false],
    [{ form: "follow", step: "s-1", values: { pin: "1234" } }, false],
  ])("%j, taken %j", (request, isTaken) => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(AccountConnectRequest, { onExcessProperty: "error" })({ attempt, ...request }))).toBe(isTaken);
  });
});

test("the answer about a step leaves out a code, a link, a whole address and a value that somebody puts beside it", () => {
  const secrets = { code: { qr: "canary" }, open: "canary", address: "canary", values: { pin: "canary" } };
  const fields = [{ name: "pin", label: "PIN", secret: true, value: "canary" }];
  const steps = [
    { kind: "input", id: "s-1", place, fields },
    { kind: "unlock", id: "s-1", place, fields, refused: true },
    { kind: "display", id: "s-1", place },
    { kind: "browser", id: "s-1", place, host: "learn.norvale.example", app: "site" },
  ];
  const cutoff = { at: "2027-01-01T10:00:00.000Z", seconds: 60, source: "provider" };
  const answers = steps.flatMap((step) => [
    { state: "step", attempt, step: { ...step, ...secrets }, cutoff },
    { state: "checking", attempt, step: { ...step, ...secrets } },
  ]);
  const told = answers.map((answer) => Schema.encodeSync(AccountConnectState)(Schema.decodeUnknownSync(AccountConnectState)(answer)));
  expect(told.map((answer) => ("step" in answer ? answer.step?.kind : undefined))).toEqual(steps.flatMap(({ kind }) => [kind, kind] as never));
  expect(JSON.stringify(told)).not.toContain("canary");
  expect(steps.every(takes(SignInStep))).toBe(true);
});
