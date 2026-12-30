import { InstallationId, ProfileId } from "@ownmcp.dev/contracts/profile";
import { Effect, Schema } from "effect";

export const Route = Schema.Literals(["mcp", "rpc", "companion"]);

export type Route = typeof Route.Type;

export const ExtensionOrigin = Schema.String.check(Schema.isPattern(/^chrome-extension:\/\/[a-p]{32}\/$/u));

export const maxPrefaceBytes = 84;

const lineFeed = 0x0a;

const installationMark = "installation=";

export const preface = (route: Exclude<Route, "companion">, profile?: string, installation?: string): Uint8Array =>
  new TextEncoder().encode(`${["ownmcp", route, ...(profile === undefined ? [] : [profile]), ...(installation === undefined ? [] : [`${installationMark}${installation}`])].join(" ")}\n`);

export const companionPreface = (origin: string): Uint8Array => new TextEncoder().encode(`ownmcp companion ${origin}\n`);

export class PrefaceInvalid extends Schema.TaggedError<PrefaceInvalid>()("PrefaceInvalid", { reason: Schema.String }) {}

const isRoute = Schema.is(Route);

const isProfile = Schema.is(ProfileId);

const isInstallation = Schema.is(InstallationId);

const isExtensionOrigin = Schema.is(ExtensionOrigin);

type Named =
  | { readonly route: "mcp" | "rpc"; readonly profile: string | undefined; readonly installation: string | undefined }
  | { readonly route: "companion"; readonly origin: string };

const routedOf = (line: Uint8Array): Named | undefined => {
  const [word, route, ...rest] = new TextDecoder().decode(line).split(" ");
  if (word !== "ownmcp" || !isRoute(route)) return undefined;
  if (route === "companion") {
    const [origin, ...others] = rest;
    return others.length === 0 && isExtensionOrigin(origin) ? { route, origin } : undefined;
  }
  if (rest.length === 0) return { route, profile: undefined, installation: undefined };
  const last = rest.at(-1) ?? "";
  const installation = last.startsWith(installationMark) ? last.slice(installationMark.length) : undefined;
  const [profile, ...others] = installation === undefined ? rest : rest.slice(0, -1);
  if (route !== "mcp" || others.length > 0) return undefined;
  if (profile !== undefined && !isProfile(profile)) return undefined;
  if (installation !== undefined && !isInstallation(installation)) return undefined;
  return { route, profile, installation };
};

const joined = (head: Uint8Array, tail: Uint8Array) => {
  const bytes = new Uint8Array(head.length + tail.length);
  bytes.set(head);
  bytes.set(tail, head.length);
  return bytes;
};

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
