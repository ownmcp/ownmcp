import { Effect, Schema } from "effect";
import { runEngine } from "../src/engine.ts";
import { statusTool } from "../src/actions.ts";
import { engineTool, makeToolbox, type Toolbox } from "../src/tools.ts";
import { viewRead } from "@ownmcp.dev/views/view";
import type { View } from "@ownmcp.dev/core/tool";
import { fixtureGrace } from "./grace.ts";

const view: View = { name: "view", read: viewRead("ui://fixture/view", "<p>Fixture</p>"), meta: (output) => ({ "fixture/card": output }), refusal: (sentence) => ({ "fixture/sentence": sentence }) };

const Answer = Schema.Struct({ tool: Schema.String });

const readTool = (name: string, view?: View) =>
  engineTool(
    { name, description: `Reads ${name}.`, input: Schema.Struct({}), output: Answer, annotations: { readOnlyHint: true }, ...(view === undefined ? {} : { view }) },
    () => Effect.succeed({ tool: name }),
  );

const largeTool = engineTool(
  { name: "large", description: "Answers with the number of characters it is asked for.", input: Schema.Struct({ bytes: Schema.Number }), output: Schema.Struct({ text: Schema.String }), annotations: { readOnlyHint: true } },
  ({ bytes }) => Effect.succeed({ text: "x".repeat(bytes) }),
);

const slowTool = engineTool(
  { name: "slow", description: "Answers after the number of milliseconds it is asked for.", input: Schema.Struct({ ms: Schema.Number }), output: Answer, annotations: { readOnlyHint: true } },
  ({ ms }) => Effect.sleep(ms).pipe(Effect.as({ tool: "slow" })),
);

const writeTool = (toolbox: Toolbox) =>
  engineTool(
    {
      name: "write",
      title: "Write a value",
      description: "Adds the read tool named by the value.",
      input: Schema.Struct({ value: Schema.String.check(Schema.isMinLength(3)) }),
      output: Answer,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true },
    },
    ({ value }) => toolbox.add(readTool(value)).pipe(Effect.as({ tool: "write" })),
  );

await runEngine(
  Effect.gen(function* () {
    const toolbox = yield* makeToolbox({
      tools: [statusTool, readTool("read"), readTool("view", view), largeTool, slowTool],
    });
    yield* toolbox.add(writeTool(toolbox));
    return toolbox;
  }),
  fixtureGrace,
);
