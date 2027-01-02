import { expect, test } from "bun:test";
import { foremost, judgedAt } from "./person-judgement.ts";

const ada = { _tag: "Subject", subject: "a" } as const;
const ben = { _tag: "Subject", subject: "b" } as const;
const nobody = { _tag: "SignedOut" } as const;
const unlike = { _tag: "Changed" } as const;
const waits = { _tag: "Throttled", until: 7, untilOrigin: "provider" } as const;

test.each([
  ["the known person", ada, "a", "Clear", "Clear"],
  ["another person", ben, "a", "Other", "Other"],
  ["a person where nobody is known", ada, undefined, "Clear", "NewSignIn"],
  ["nobody", nobody, "a", "Clear", "NewSignIn"],
  ["another form", unlike, "a", "Clear", "NewSignIn"],
  ["a time to wait", waits, "a", "Waits", "Waits"],
  ["a refusal", { _tag: "Denied" }, "a", "Unanswered", "Unanswered"],
  ["no answer", undefined, "a", "Unanswered", "Unanswered"],
] as const)("an origin that answers with %s", (_, report, known, beforeWindow, newSignIn) => {
  expect([true, false].map((isSameSignIn) => judgedAt({ report, known, isSameSignIn })._tag)).toEqual([beforeWindow, newSignIn]);
});

test("every origin has to be clear, and the longest time to wait counts", () => {
  const short = { _tag: "Waits", until: 2, untilOrigin: "provider" } as const;
  const long = { _tag: "Waits", until: 600, untilOrigin: "provider" } as const;
  expect([foremost([{ _tag: "Clear" }, { _tag: "Clear" }]), foremost([{ _tag: "Clear" }, { _tag: "NewSignIn" }]), foremost([{ _tag: "NewSignIn" }, { _tag: "Other" }]), foremost([short, { _tag: "Other" }, long])]).toEqual([{ _tag: "Clear" }, { _tag: "NewSignIn" }, { _tag: "Other" }, long]);
});
