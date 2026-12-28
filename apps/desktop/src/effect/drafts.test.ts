import { expect, test } from "bun:test";
import { makeDrafts, newSubmission } from "$lib/drafts.ts";
import { loadSubmissions } from "$lib/submissions.ts";

const linked = [
  ["to", "a@b.example"],
  ["to", "c@d.example"],
] as const;

test("a tool location without a draft shows the inputs of its link", () => {
  const { draftOf } = makeDrafts();
  expect(draftOf("/tool/mail/send?to=a%40b.example&to=c%40d.example", linked)).toEqual(linked);
});

test("a kept draft replaces the linked inputs at its own location only", () => {
  const { draftOf, keepDraft } = makeDrafts();
  const edited = [
    ["to", "a@b.example"],
    ["to", "e@f.example"],
  ] as const;
  keepDraft("/tool/mail/send?to=x", edited);
  expect(draftOf("/tool/mail/send?to=x", [["to", "x"]])).toEqual(edited);
  expect(draftOf("/tool/mail/send?to=y", [["to", "y"]])).toEqual([["to", "y"]]);
});

test("the same message has another digest on the disk for each account and each tool", () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const disk = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: (key: string) => disk.get(key) ?? null, setItem: (key: string, value: string) => void disk.set(key, value), removeItem: (key: string) => void disk.delete(key) },
    configurable: true,
  });
  try {
    const { keepSubmission } = makeDrafts();
    for (const account of ["alex-morgan", "alex-morgan-consulting"]) keepSubmission(newSubmission("send", account, linked, { to: "a@b.example" }, `intent of ${account}`));
    keepSubmission(newSubmission("reply", "alex-morgan", linked, { to: "a@b.example" }, "intent of alex-morgan"));
    const digests = loadSubmissions().map(({ digest }) => digest);
    expect(digests).toHaveLength(3);
    expect(new Set(digests).size).toBe(3);
  } finally {
    if (before === undefined) Reflect.deleteProperty(globalThis, "localStorage");
    else Object.defineProperty(globalThis, "localStorage", before);
  }
});

test("an open write is found by its own fields only and keeps the input it was sent with", () => {
  const { heldSubmission, keepSubmission } = makeDrafts();
  const sent = { to: ["a@b.example", "c@d.example"] };
  keepSubmission(newSubmission("send", "alex-morgan", linked, sent, "intent"));
  expect(heldSubmission("send", "alex-morgan", linked, {})).toMatchObject({ intentId: "intent", input: sent });
  expect(heldSubmission("send", "alex-morgan", [["to", "a@b.example"]], {})).toBeNull();
});
