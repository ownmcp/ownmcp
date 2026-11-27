import { requiresUserInteraction } from "@ownmcp/core/tool";
import { Effect, Schema } from "effect";
import { runEngine } from "../src/engine.ts";
import { statusTool } from "../src/status.ts";
import { engineTool, makeToolbox, type Toolbox } from "../src/tools.ts";
import { fixtureGrace } from "./grace.ts";

const viewUri = "ui://fixture/view";
const viewMime = "text/html;profile=mcp-app";
const viewHtml = "<p>Fixture</p>";

const Answer = Schema.Struct({ tool: Schema.String });

const readTool = (name: string, meta?: { readonly ui: { readonly resourceUri: string } }) =>
  engineTool(
    { name, description: `Reads ${name}.`, input: Schema.Struct({}), output: Answer, annotations: { readOnlyHint: true }, ...(meta === undefined ? {} : { meta }) },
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
      meta: { [requiresUserInteraction]: true },
    },
    ({ value }) => toolbox.add(readTool(value)).pipe(Effect.as({ tool: "write" })),
  );

await runEngine(
  Effect.gen(function* () {
    const toolbox = yield* makeToolbox({
      tools: [statusTool, readTool("read"), readTool("view", { ui: { resourceUri: viewUri } }), largeTool, slowTool],
      resources: [{ uri: viewUri, name: "view", mimeType: viewMime, text: viewHtml }],
    });
    yield* toolbox.add(writeTool(toolbox));
    return toolbox;
  }),
  fixtureGrace,
);
