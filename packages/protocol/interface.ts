import { InstallationId, ProfileId } from "@ownmcp.dev/contracts/profile";
import { Effect, Schema } from "effect";

export const Route = Schema.Literals(["mcp", "rpc", "fence"]);

export type Route = typeof Route.Type;

export const maxPrefaceBytes = 123;

const lineFeed = 0x0a;

const installationMark = "installation=";

const fenceMark = "fence=";

const isFenceToken = Schema.is(Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)));

const lineOf = (words: ReadonlyArray<string>) => new TextEncoder().encode(`${["ownmcp", ...words].join(" ")}\n`);

export const newFenceToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

export const preface = (route: Exclude<Route, "fence">, profile?: string, installation?: string, fence?: string): Uint8Array =>
  lineOf([route, ...(profile === undefined ? [] : [profile]), ...(installation === undefined ? [] : [`${installationMark}${installation}`]), ...(fence === undefined ? [] : [`${fenceMark}${fence}`])]);

export const fencePreface = (token: string): Uint8Array => lineOf(["fence", token]);

export class PrefaceInvalid extends Schema.TaggedError<PrefaceInvalid>()("PrefaceInvalid", { reason: Schema.String }) {}

const isRoute = Schema.is(Route);

const isProfile = Schema.is(ProfileId);

const isInstallation = Schema.is(InstallationId);

const marked = (words: ReadonlyArray<string>, mark: string): readonly [string | undefined, ReadonlyArray<string>] => {
  const last = words.at(-1);
  return last?.startsWith(mark) === true ? [last.slice(mark.length), words.slice(0, -1)] : [undefined, words];
};

const routedOf = (line: Uint8Array): Named | undefined => {
  const [word, route, ...rest] = new TextDecoder().decode(line).split(" ");
  if (word !== "ownmcp" || !isRoute(route)) return undefined;
  if (route === "fence") {
    const [token, ...others] = rest;
    return others.length === 0 && token !== undefined && isFenceToken(token) ? { route, profile: undefined, installation: undefined, fence: token } : undefined;
  }
  if (rest.length === 0) return { route, profile: undefined, installation: undefined, fence: undefined };
  const [fence, unfenced] = marked(rest, fenceMark);
  const [installation, named] = marked(unfenced, installationMark);
  const [profile, ...others] = named;
  if (route !== "mcp" || others.length > 0) return undefined;
  if (profile !== undefined && !isProfile(profile)) return undefined;
  if (installation !== undefined && !isInstallation(installation)) return undefined;
  if (fence !== undefined && !isFenceToken(fence)) return undefined;
  return { route, profile, installation, fence };
};

const joined = (head: Uint8Array, tail: Uint8Array) => {
  const bytes = new Uint8Array(head.length + tail.length);
  bytes.set(head);
  bytes.set(tail, head.length);
  return bytes;
};

type Named =
  | { readonly route: Exclude<Route, "fence">; readonly profile: string | undefined; readonly installation: string | undefined; readonly fence: string | undefined }
  | { readonly route: "fence"; readonly profile: undefined; readonly installation: undefined; readonly fence: string };

export type Routed = Named & { readonly readable: ReadableStream<Uint8Array> };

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
