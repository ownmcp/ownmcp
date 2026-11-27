import { protocols } from "@ownmcp/front/server";
import { Exit, Layer, Option, Schema } from "effect";
import { McpSchema } from "effect/ai";
import { DevToolsSchema } from "effect/devtools";
import { Socket } from "effect/socket";
import { productTools } from "./product.ts";

type Check = (value: unknown) => boolean;

const oneOf = (values: Iterable<string>): Check => {
  const held = new Set(values);
  return (value) => typeof value === "string" && held.has(value);
};

const statusCode = oneOf(
  [
    McpSchema.PARSE_ERROR_CODE,
    McpSchema.INVALID_REQUEST_ERROR_CODE,
    McpSchema.METHOD_NOT_FOUND_ERROR_CODE,
    McpSchema.INVALID_PARAMS_ERROR_CODE,
    McpSchema.INTERNAL_ERROR_CODE,
    McpSchema.HEADER_MISMATCH_ERROR_CODE,
    McpSchema.UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE,
  ].map(String),
);

const methods = new Set(protocols.flatMap((protocol) => [...protocol.clientRpcs.requests.keys()]));

const tools = new Set(productTools.map((tool) => tool.definition.name));

export const allowlist = {
  spanNames: methods,
  toolSpanPrefix: "tools/call ",
  tools,
  placeholder: "unlisted span",
  failure: "failed",
  traceId: /^[0-9a-f]{32}$/,
  spanId: /^[0-9a-f]{16}$/,
  attributes: new Map<string, Check>([
    ["mcp.method.name", oneOf(methods)],
    ["mcp.protocol.version", oneOf(protocols.map((protocol) => protocol.protocolVersion))],
    ["network.transport", oneOf(["pipe", "tcp"])],
    ["gen_ai.operation.name", oneOf(["execute_tool"])],
    ["gen_ai.tool.name", oneOf(tools)],
    ["rpc.status_code", statusCode],
    ["error.type", (value) => statusCode(value) || value === "tool_error"],
  ]),
} as const;

const spanName = (name: string) =>
  allowlist.spanNames.has(name) || (name.startsWith(allowlist.toolSpanPrefix) && allowlist.tools.has(name.slice(allowlist.toolSpanPrefix.length))) ? name : allowlist.placeholder;

const attributes = (held: ReadonlyMap<string, unknown>) => new Map([...held].filter(([key, value]) => allowlist.attributes.get(key)?.(value) === true));

const status = (held: DevToolsSchema.SpanStatus, kept: ReadonlyMap<string, unknown>): DevToolsSchema.SpanStatus =>
  held._tag === "Started"
    ? { _tag: "Started", startTime: held.startTime }
    : { _tag: "Ended", startTime: held.startTime, endTime: held.endTime, exit: Exit.isSuccess(held.exit) ? Exit.void : Exit.fail(kept.get("rpc.status_code") ?? allowlist.failure) };

const parent = (held: Option.Option<DevToolsSchema.ParentSpan>): Option.Option<Option.Option<DevToolsSchema.ParentSpan>> =>
  Option.match(held, {
    onNone: () => Option.some(Option.none()),
    onSome: (span) => (span._tag === "Span" ? Option.map(allowedSpan(span), Option.some) : Option.none()),
  });

const allowedSpan = (span: DevToolsSchema.Span): Option.Option<DevToolsSchema.Span> => {
  if (!allowlist.traceId.test(span.traceId) || !allowlist.spanId.test(span.spanId)) return Option.none();
  const kept = attributes(span.attributes);
  return Option.map(parent(span.parent), (allowedParent) => ({
    _tag: "Span",
    traceId: span.traceId,
    spanId: span.spanId,
    name: spanName(span.name),
    sampled: span.sampled,
    attributes: kept,
    status: status(span.status, kept),
    parent: allowedParent,
  }));
};

export const allowedRequest = (request: DevToolsSchema.Request): Option.Option<DevToolsSchema.Request> => {
  switch (request._tag) {
    case "Ping":
      return Option.some({ _tag: "Ping" });
    case "Span":
      return allowedSpan(request);
    case "SpanEvent":
    case "MetricsSnapshot":
      return Option.none();
  }
};

const Line = Schema.fromJsonString(Schema.toCodecJson(DevToolsSchema.Request));

const decodeLine = Schema.decodeUnknownOption(Line);

const encodeLine = Schema.encodeOption(Line);

export const allowedLines = (text: string) =>
  text
    .split("\n")
    .flatMap((line) => Option.toArray(Option.flatMap(Option.flatMap(decodeLine(line), allowedRequest), encodeLine)))
    .map((line) => `${line}\n`)
    .join("");

class AllowlistedWebSocket extends WebSocket {
  override send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    const allowed = typeof data === "string" ? allowedLines(data) : "";
    if (allowed.length > 0) super.send(allowed);
  }
}

export const allowlistedWebSocket = Layer.succeed(Socket.WebSocketConstructor, (url) => new AllowlistedWebSocket(url));
