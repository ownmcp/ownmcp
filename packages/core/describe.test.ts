import { describe as group, expect, test } from "bun:test";
import { Schema } from "effect";
import { describe } from "./describe.ts";
import type { ReadTool, WriteTool } from "./tool.ts";

const shared = { input: Schema.Struct({}), output: Schema.Struct({}) };

const send: WriteTool = { ...shared, name: "message_send", description: "Sends a message.", annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } };

const list: ReadTool = { ...shared, name: "conversation_list", description: "Lists the conversations.", annotations: { readOnlyHint: true } };

group("the generated tool description", () => {
  test("a write adds the retry, repeat and joint-use rules of its controls to the declaration, and a read keeps the declaration alone", () => {
    const [write, read] = [describe(send), describe(list)];
    expect({
      declared: write.startsWith("Sends a message.\n\n"),
      retry: /intentId[^.]*same intentId and the same input/u.test(write),
      repeat: /repeatOf[^.]*again on purpose/u.test(write),
      joint: write.includes("both intentId and repeatOf is refused"),
      read,
    }).toEqual({ declared: true, retry: true, repeat: true, joint: true, read: "Lists the conversations." });
  });
});
