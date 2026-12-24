import { isJournaled, type ToolDefinition } from "./tool.ts";

export const writeControls = [
  "Every write takes two optional controls.",
  "intentId names one intent: a retry with the same intentId and input sends only if no earlier attempt since the start of the journal could have reached the site.",
  "repeatOf takes the claim id of an earlier write with the same input and sends that content again on purpose.",
  "A call with both intentId and repeatOf is refused.",
].join(" ");

export const describe = (tool: ToolDefinition) => (isJournaled(tool) ? `${tool.description}\n\n${writeControls}` : tool.description);
