import { type Arrival, arrival } from "@ownmcp.dev/core/call-order";
import { Context, type Effect, Option, type Result, Schema, type Scope } from "effect";
import { McpSchema } from "effect/ai";

export type Leaving = { readonly lives: () => boolean; readonly taken: (lastByte: number) => void; readonly end: () => void };

export type Call = { readonly hold: (leaving: Leaving) => void };

export const heldBy = (leavings: Array<Leaving>) => {
  let over = false;
  return {
    call: {
      hold: (leaving) => {
        if (over) leaving.end();
        else leavings.push(leaving);
      },
    } satisfies Call,
    close: () => {
      over = true;
    },
  };
};

export const CurrentCall = Context.Reference<Call>("ownmcp/front/CurrentCall", { defaultValue: () => ({ hold: ({ end }) => end() }) });

export type Listen = { readonly subscription: string; readonly uris: ReadonlyArray<string> };

export type Updates = { readonly acknowledged: Effect.Effect<void>; readonly owns: (uri: string) => boolean; readonly taken: (uri: string) => Leaving | undefined };

export type ListenRefusal = { readonly status: number; readonly message: string; readonly data: { readonly code: string; readonly nextAction: { readonly kind: string } } };

export type Listens = (listen: Listen) => Effect.Effect<Result.Result<Updates, ListenRefusal>, never, Scope.Scope>;

export const openEndedMethods: ReadonlySet<string> = new Set(["subscriptions/listen"]);

const Listening = Schema.fromJsonString(Schema.Struct({ params: Schema.Struct({ notifications: Schema.Struct({ resourceSubscriptions: Schema.Array(Schema.String) }) }) }));

const readListening = Schema.decodeUnknownOption(Listening);

export const urisIn = (request: string): ReadonlyArray<string> => Option.match(readListening(request), { onNone: () => [], onSome: ({ params }) => params.notifications.resourceSubscriptions });

const Subscription = Schema.Struct({ "io.modelcontextprotocol/subscriptionId": Schema.Union([Schema.String, Schema.Number]) });

const Notice = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ method: Schema.Literal("notifications/subscriptions/acknowledged"), params: Schema.Struct({ _meta: Subscription }) }),
    Schema.Struct({ method: Schema.Literal("notifications/resources/updated"), params: Schema.Struct({ _meta: Subscription, uri: Schema.String }) }),
    Schema.Struct({ method: Schema.Literal("notifications/cancelled"), params: Schema.Struct({ requestId: Schema.Union([Schema.String, Schema.Number]) }) }),
  ]),
);

const readNotice = Schema.decodeUnknownOption(Notice);

export type Notice = { readonly _tag: "Acknowledged" | "Cancelled"; readonly subscription: string | number } | { readonly _tag: "Updated"; readonly subscription: string | number; readonly uri: string };

export const noticeIn = (message: string): Notice | undefined => {
  const found = message.includes('"method":"notifications/') ? Option.getOrUndefined(readNotice(message)) : undefined;
  if (found === undefined) return undefined;
  if (found.method === "notifications/cancelled") return { _tag: "Cancelled", subscription: found.params.requestId };
  const subscription = found.params._meta["io.modelcontextprotocol/subscriptionId"];
  return found.method === "notifications/resources/updated" ? { _tag: "Updated", subscription, uri: found.params.uri } : { _tag: "Acknowledged", subscription };
};

const Fields = Schema.Record(Schema.String, Schema.Json);

const ToolCall = Schema.fromJsonString(
  Schema.StructWithRest(Schema.Struct({ method: Schema.Literal("tools/call"), params: Schema.StructWithRest(Schema.Struct({ _meta: Schema.optionalKey(Fields) }), [Fields]) }), [Fields]),
);

const readCall = Schema.decodeUnknownOption(ToolCall);

type Asked = { readonly leavings: Array<Leaving>; readonly call: Call; readonly close: () => void; readonly arrival: Arrival };

export type Asking = { readonly line: string; readonly cancelled: () => void; readonly answered: () => void };

export type Taken = { readonly text: string; readonly bytes: Uint8Array };

const encoder = new TextEncoder();

export const callsOf = () => {
  const label = `ownmcp/${crypto.randomUUID()}`;
  const labelled = new RegExp(`(,?)"${label}":(\\d+)(,?)`, "u");
  const asked = new Map<number, Asked>();
  let last = 0;
  let written = 0;

  const over = (number: number, { close, arrival }: Asked) => {
    close();
    arrival.answered();
    return asked.delete(number);
  };

  const ended = (number: number, held: Asked) => {
    if (over(number, held)) for (const { end } of held.leavings) end();
  };

  const ask = (line: string): Asking | undefined => {
    const read = readCall(line);
    if (Option.isNone(read)) return undefined;
    const number = (last += 1);
    const leavings: Array<Leaving> = [];
    const held: Asked = { leavings, ...heldBy(leavings), arrival: arrival() };
    asked.set(number, held);
    const { params, ...request } = read.value;
    return {
      line: `${JSON.stringify({ ...request, params: { ...params, _meta: { ...params._meta, [label]: number } } })}\n`,
      cancelled: () => ended(number, held),
      answered: () => void over(number, held),
    };
  };

  const callIn = (metadata: Readonly<Record<string, unknown>> | undefined) => {
    const number = metadata?.[label];
    const found = typeof number === "number" ? asked.get(number) : undefined;
    if (typeof number !== "number" || found === undefined) return undefined;
    return {
      call: found.call,
      arrived: found.arrival.call,
      answered: (result: McpSchema.CallToolResult) => {
        found.close();
        return found.leavings.length === 0 ? result : new McpSchema.CallToolResult({ ...result, _meta: { ...result._meta, [label]: number } });
      },
      left: () => ended(number, found),
    };
  };

  const leaves = (number: number) => {
    const held = asked.get(number);
    if (held === undefined) return undefined;
    if (!held.leavings.every(({ lives }) => lives())) return void ended(number, held);
    over(number, held);
    return held.leavings;
  };

  const taken = (message: string, update?: Leaving): Taken | undefined => {
    const found = message.includes(label) ? labelled.exec(message) : null;
    const leavings = found === null ? (update === undefined ? [] : [update]) : leaves(Number(found[2]));
    if (leavings === undefined) return undefined;
    const text = found === null ? message : `${message.slice(0, found.index)}${found[1] === "" || found[3] === "" ? "" : ","}${message.slice(found.index + found[0].length)}`;
    const bytes = encoder.encode(text);
    written += bytes.length;
    for (const leaving of leavings) leaving.taken(written);
    return { text, bytes };
  };

  const dropped = () => {
    for (const [number, held] of asked) over(number, held);
  };

  return { ask, callIn, taken, dropped };
};

export type Calls = ReturnType<typeof callsOf>;
