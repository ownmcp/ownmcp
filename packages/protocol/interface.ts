import { ProfileId } from "@ownmcp/contracts/profile";
import { Effect, Schema } from "effect";

export const Route = Schema.Literals(["mcp", "rpc"]);

export type Route = typeof Route.Type;

export const maxPrefaceBytes = 44;

const lineFeed = 0x0a;

export const preface = (route: Route, profile?: string): Uint8Array => new TextEncoder().encode(`${["ownmcp", route, ...(profile === undefined ? [] : [profile])].join(" ")}\n`);

export class PrefaceInvalid extends Schema.TaggedError<PrefaceInvalid>()("PrefaceInvalid", { reason: Schema.String }) {}

const isRoute = Schema.is(Route);

const isProfile = Schema.is(ProfileId);

const routedOf = (line: Uint8Array) => {
  const [word, route, profile, ...rest] = new TextDecoder().decode(line).split(" ");
  if (word !== "ownmcp" || !isRoute(route) || rest.length > 0) return undefined;
  if (profile === undefined) return { route, profile };
  return route === "mcp" && isProfile(profile) ? { route, profile } : undefined;
};

const joined = (head: Uint8Array, tail: Uint8Array) => {
  const bytes = new Uint8Array(head.length + tail.length);
  bytes.set(head);
  bytes.set(tail, head.length);
  return bytes;
};

export type Routed = { readonly route: Route; readonly profile: string | undefined; readonly readable: ReadableStream<Uint8Array> };

export const readPreface = (readable: ReadableStream<Uint8Array>): Effect.Effect<Routed, PrefaceInvalid> =>
  Effect.suspend(() => {
    const reader = readable.getReader();
    const continued = (rest: Uint8Array) =>
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          if (rest.length > 0) controller.enqueue(rest);
        },
        pull: async (controller) => {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
    const refuse = (reason: string) => Effect.andThen(Effect.promise(() => reader.cancel().catch(() => undefined)), Effect.fail(new PrefaceInvalid({ reason })));
    const read = Effect.tryPromise({ try: () => reader.read(), catch: () => new PrefaceInvalid({ reason: "the connection failed before its preface ended" }) });
    const take = (held: Uint8Array): Effect.Effect<Routed, PrefaceInvalid> => {
      const end = held.subarray(0, maxPrefaceBytes).indexOf(lineFeed);
      if (end !== -1) {
        const named = routedOf(held.subarray(0, end));
        return named === undefined ? refuse("the preface names no route") : Effect.succeed({ ...named, readable: continued(held.subarray(end + 1)) });
      }
      if (held.length >= maxPrefaceBytes) return refuse(`the preface is longer than ${maxPrefaceBytes} bytes`);
      return Effect.flatMap(read, (next) => (next.done ? refuse("the connection ended before its preface ended") : take(joined(held, next.value))));
    };
    return Effect.onInterrupt(take(new Uint8Array(0)), () => Effect.promise(() => reader.cancel().catch(() => undefined)));
  });
