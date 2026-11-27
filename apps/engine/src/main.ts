import { runEngine } from "./engine.ts";
import { statusTool } from "./status.ts";
import { makeToolbox } from "./tools.ts";

await runEngine(makeToolbox({ tools: [statusTool], resources: [] }));
