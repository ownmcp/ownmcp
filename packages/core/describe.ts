import type { ToolDefinition } from "./tool.ts";

export const writeControls = [
  "Every write takes two optional controls.",
  "intentId names one intent: after a lost reply, call again with the same intentId and the same input, and the device returns the original attempt without sending the write again.",
  "repeatOf takes the claim id of an earlier write with the same input and sends that content again on purpose.",
  "A call with both intentId and repeatOf is refused.",
].join(" ");

export const describe = ({ description, annotations }: ToolDefinition) => (annotations.readOnlyHint ? description : `${description}\n\n${writeControls}`);
