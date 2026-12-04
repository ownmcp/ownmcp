import { describe, expect, test } from "bun:test";
import { allowedLines } from "./development-allowlist.ts";

const traceId = "81500dd7981c9a75eb3b62770dc5a52c";

const spanId = "902f4ddf02521bd0";

const success = { _tag: "Success", value: null };

const ended = (exit: object) => ({ _tag: "Ended", startTime: "1795812728860989083", endTime: "1795812728861177416", exit });

const span = (fields: { readonly name?: string; readonly attributes?: readonly (readonly [string, unknown])[]; readonly exit?: object; readonly parent?: object }) =>
  JSON.stringify({
    _tag: "Span",
    spanId,
    traceId,
    name: fields.name ?? "tools/call ownmcp_status_show",
    sampled: true,
    attributes: fields.attributes ?? [],
    status: ended(fields.exit ?? success),
    parent: fields.parent ?? { _tag: "None" },
  });

const records = (text: string): unknown[] =>
  text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));

const passed = (line: string) => records(allowedLines(`${line}\n`));

describe("the allowlist of the development peer", () => {
  test.each([
    ["mcp.method.name", "tools/call", "CANARY_METHOD"],
    ["mcp.protocol.version", "2026-07-28", "2025-11-25"],
    ["network.transport", "pipe", "CANARY_TRANSPORT"],
    ["gen_ai.operation.name", "execute_tool", "CANARY_OPERATION"],
    ["gen_ai.tool.name", "ownmcp_status_show", "CANARY_TOOL"],
    ["rpc.status_code", "-32602", "123456"],
    ["error.type", "tool_error", "CANARY_ERROR"],
    ["error.type", "-32601", "-999999"],
  ])("keeps %s with the value %s and drops the value %s", (key, kept, dropped) => {
    expect(passed(span({ attributes: [[key, kept]] }))).toEqual([JSON.parse(span({ attributes: [[key, kept]] }))]);
    expect(passed(span({ attributes: [[key, dropped]] }))).toEqual([JSON.parse(span({}))]);
  });

  test("drops every key it does not list", () => {
    expect(
      passed(
        span({
          attributes: [
            ["mcp.resource.uri", "secret://resource?token=CANARY_URI"],
            ["jsonrpc.request.id", "CANARY_ID"],
            ["gen_ai.tool.call.arguments", '{"CANARY_ARGUMENT":1}'],
          ],
        }),
      ),
    ).toEqual([JSON.parse(span({}))]);
  });

  test("sends a span of an unlisted name or of an unregistered tool under the placeholder name", () => {
    expect(passed(span({ name: "prompts/get CANARY_PROMPT" }))).toEqual([JSON.parse(span({ name: "unlisted span" }))]);
    expect(passed(span({ name: "tools/call CANARY_TOOL" }))).toEqual([JSON.parse(span({ name: "unlisted span" }))]);
    expect(passed(span({ name: "tools/list" }))).toEqual([JSON.parse(span({ name: "tools/list" }))]);
  });

  test("ends a failed span with its status code or a fixed failure and no cause", () => {
    const cause = { _tag: "Failure", cause: [{ _tag: "Fail", error: { name: "Error", message: "CANARY_CAUSE", stack: "Error: CANARY_CAUSE\n    at call (engine.ts:1:1)" } }] };
    expect(passed(span({ attributes: [["rpc.status_code", "-32603"]], exit: cause }))).toEqual([
      JSON.parse(span({ attributes: [["rpc.status_code", "-32603"]], exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: "-32603" }] } })),
    ]);
    expect(passed(span({ exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: "CANARY_DEFECT" }] } }))).toEqual([
      JSON.parse(span({ exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: "failed" }] } })),
    ]);
  });

  test("drops a span whose trace a caller started", () => {
    const external = { _tag: "Some", value: { _tag: "ExternalSpan", spanId: "feedfacefeedface", traceId, sampled: true } };
    expect(passed(span({ parent: external }))).toEqual([]);
    const child = { _tag: "Some", value: JSON.parse(span({ parent: external })) };
    expect(passed(span({ parent: child }))).toEqual([]);
  });

  test("drops span events and metric snapshots and keeps pings", () => {
    const event = JSON.stringify({ _tag: "SpanEvent", traceId, spanId, name: "CANARY_EVENT", startTime: "3", attributes: { message: "CANARY_EVENT_TEXT" } });
    const metrics = JSON.stringify({
      _tag: "MetricsSnapshot",
      metrics: [{ id: "ownmcp_front_tool_registrations", type: "Gauge", description: "Tool registrations held by the MCP registries of live connections.", attributes: { connection: "CANARY_CONNECTION" }, state: { value: 0 } }],
    });
    expect(records(allowedLines(`${event}\n${metrics}\n${JSON.stringify({ _tag: "Ping" })}\n`))).toEqual([{ _tag: "Ping" }]);
  });
});
