import { actionTools } from "./actions.ts";
import { makeToolbox } from "./tools.ts";

export const productTools = actionTools;

export const productToolbox = makeToolbox({ tools: productTools, resources: [] });
