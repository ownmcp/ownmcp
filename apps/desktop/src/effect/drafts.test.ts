import { expect, test } from "bun:test";
import { draftOf, keepDraft } from "$lib/drafts.ts";

const linked = [
  ["to", "a@b.example"],
  ["to", "c@d.example"],
] as const;

test("a tool location without a draft shows the inputs of its link", () => {
  expect(draftOf("/tool/mail/send?to=a%40b.example&to=c%40d.example", linked)).toEqual(linked);
});

test("a kept draft replaces the linked inputs at its own location only", () => {
  const edited = [
    ["to", "a@b.example"],
    ["to", "e@f.example"],
  ] as const;
  keepDraft("/tool/mail/send?to=x", edited);
  expect(draftOf("/tool/mail/send?to=x", [["to", "x"]])).toEqual(edited);
  expect(draftOf("/tool/mail/send?to=y", [["to", "y"]])).toEqual([["to", "y"]]);
});
