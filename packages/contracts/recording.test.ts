import { expect, test } from "bun:test";
import { Schema } from "effect";
import { AssistantRecording, OwnerRecording } from "./recording.ts";

const listed = {
  id: "r-1",
  owner: { account: "a-1" },
  website: "shop.example",
  assistant: { entry: "stdio", profile: "codex" },
  tasks: ["Download the invoice"],
  began: "2027-01-02T09:00:00.000Z",
  end: { state: "done", ended: "2027-01-02T09:10:00.000Z" },
  last: { at: "2027-01-02T09:09:00.000Z", action: "click", name: "Download invoice" },
  lines: 12,
  bytes: 4096,
};

test("the owner reads the name of the last pressed element, and an assistant gets the step without it", () => {
  const recording = Schema.decodeUnknownSync(OwnerRecording)(listed);
  const { name: _, ...step } = listed.last;
  expect({ owner: Schema.encodeSync(OwnerRecording)(recording).last, assistant: Schema.encodeSync(AssistantRecording)(recording).last }).toEqual({ owner: listed.last, assistant: step });
});

test.each(["Pay\u202Eyap", "two\nlines", "", "x".repeat(81)])("the name of an element is refused as %j", (name) => {
  expect(Schema.is(OwnerRecording)({ ...Schema.decodeUnknownSync(OwnerRecording)(listed), last: { ...Schema.decodeUnknownSync(OwnerRecording)(listed).last, name } })).toBe(false);
});
