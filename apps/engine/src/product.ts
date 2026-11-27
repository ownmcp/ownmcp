import { statusTool } from "./status.ts";
import { makeToolbox } from "./tools.ts";

export const productTools = [statusTool];

export const productToolbox = makeToolbox({ tools: productTools, resources: [] });
