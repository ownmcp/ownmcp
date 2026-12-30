import { readPreface } from "@ownmcp.dev/protocol/interface";
import { Effect, Exit, Scope } from "effect";
import type { Endpoint } from "../src/endpoint.ts";
import type { Duplex } from "../src/session.ts";
import { Transport } from "../src/transport.ts";
import { within } from "./harness.ts";

export type Reader = { readonly read: () => Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }> };

export type CompanionLink = { readonly origin: string; readonly duplex: Duplex; readonly reader: () => Reader };

export const companionListener = async (target: Endpoint) => {
  const links: CompanionLink[] = [];
  const waiting: ((link: CompanionLink) => void)[] = [];
  const scope = Effect.runSync(Scope.make());
  const accept = async (duplex: Duplex) => {
    const routed = await Effect.runPromise(readPreface(duplex.readable));
    if (routed.route !== "companion") throw new Error(`The host named the route ${routed.route}.`);
    const link = { origin: routed.origin, duplex, reader: () => routed.readable.getReader() };
    links.push(link);
    waiting.shift()?.(link);
  };
  await Effect.runPromise(Transport.use((transport) => transport.listen(target, (duplex) => void accept(duplex).catch(() => undefined), () => undefined)).pipe(Effect.provide(Transport.layer), Scope.provide(scope)));
  return {
    links,
    next: () => within(new Promise<CompanionLink>((resolve) => waiting.push(resolve)), 8_000, "The link"),
    close: async () => {
      for (const { duplex } of links) duplex.destroy();
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
};

export const bytesOf = async (reader: Reader, count = Number.POSITIVE_INFINITY) => {
  const chunks: Uint8Array[] = [];
  for (let size = 0; size < count; ) {
    const next = await reader.read();
    if (next.value === undefined) break;
    chunks.push(next.value);
    size += next.value.length;
  }
  return Buffer.concat(chunks);
};
