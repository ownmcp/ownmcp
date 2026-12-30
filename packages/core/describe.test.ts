import { describe as group, expect, test } from "bun:test";
import { Schema } from "effect";
import { describe } from "./describe.ts";
import type { ReadTool, WriteTool } from "./tool.ts";

const shared = { input: Schema.Struct({}), output: Schema.Struct({}) };

const writes = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

const send: WriteTool = { ...shared, name: "message_send", description: "Sends a message.", annotations: writes, journaled: true };

const local: WriteTool = { ...shared, name: "settings_set", description: "Replaces the settings.", annotations: writes };

const list: ReadTool = { ...shared, name: "conversation_list", description: "Lists the conversations.", annotations: { readOnlyHint: true } };

group("the generated tool description", () => {
  test("a journaled write adds the retry, repeat and joint-use rules of its controls to the declaration, and a local write and a read keep the declaration alone", () => {
    const [write, unjournaled, read] = [describe(send), describe(local), describe(list)];
    expect({
      declared: write.startsWith("Sends a message.\n\n"),
      retry: /intentId[^.]*same intentId and input sends only if no earlier attempt/u.test(write),
      repeat: /repeatOf[^.]*again on purpose/u.test(write),
      joint: write.includes("both intentId and repeatOf is refused"),
      unjournaled,
      read,
    }).toEqual({ declared: true, retry: true, repeat: true, joint: true, unjournaled: "Replaces the settings.", read: "Lists the conversations." });
  });

  test("a journaled write tells the agent to ask the person before it repeats an open attempt that the site does not show", () => {
    expect(describe(send)).toMatch(/maybe_committed[^.]*do not find it there, ask the person before you send it again/u);
  });
});
