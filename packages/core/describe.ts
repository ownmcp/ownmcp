import { isJournaled, type ToolDefinition } from "./tool.ts";

export const writeControls = [
  "Every write takes two optional controls.",
  "intentId names one intent: a retry with the same intentId and input sends only if no earlier attempt with that intentId could have reached the site.",
  "An intentId that was held is used up: after an answer that says to ask the person, their yes is a new intentId.",
  "repeatOf takes the claim id of an earlier write with the same input and sends that content again on purpose.",
  "A call with both intentId and repeatOf is refused.",
  "If a call of this tool was stopped, was recorded as rejected or ended without a result, the change may still have reached the site: read ownmcp_attempt_list with this tool and account before you repeat it or say that nothing happened.",
  "If that attempt is maybe_committed, the site can show the change late: when you do not find it there, ask the person before you send it again.",
].join(" ");

export const describe = (tool: ToolDefinition) => (isJournaled(tool) ? `${tool.description}\n\n${writeControls}` : tool.description);
