import type { Assistant } from "../profiles.ts";
import { Context, Option, Schema } from "effect";

export type Session = { readonly id: string; readonly isOneClient: boolean };

export const ReadingSession = Context.Reference<Session | undefined>("ownmcp/engine/ReadingSession", { defaultValue: () => undefined });

export type Feed = { readonly integration: string; readonly account: string };

export type Listen = { readonly session: Session; readonly subscription: string; readonly feed: Feed };

export type Rank = { readonly logGeneration: number; readonly grant: number };

export type Reached = Rank & { readonly sequence: number };

const Named = Schema.Struct({ "io.modelcontextprotocol/subscriptionId": Schema.Union([Schema.String, Schema.Number]) });

const decodeNamed = Schema.decodeUnknownOption(Named);

export const subscriptionIn = (metadata: unknown) => Option.getOrUndefined(Option.map(decodeNamed(metadata), (named) => String(named["io.modelcontextprotocol/subscriptionId"])));

export const sessionOf = (caller: Assistant): Session =>
  caller._tag === "Profile" ? { id: `stdio/${crypto.randomUUID()}`, isOneClient: true } : { id: `tailscale/${caller.issuer}/${caller.clientId}`, isOneClient: false };

const isSameFeed = (one: Feed, other: Feed) => one.integration === other.integration && one.account === other.account;

export const makeDelivered = () => {
  const held = new Map<Listen, Reached | undefined>();

  const named = (session: Session, feed: Feed, subscription: string | undefined) => {
    const listens = [...held.keys()].filter((listen) => listen.session.id === session.id && isSameFeed(listen.feed, feed));
    if (subscription !== undefined) return listens.find((listen) => listen.subscription === subscription);
    return session.isOneClient && listens.length === 1 ? listens[0] : undefined;
  };

  return {
    opened: (listen: Listen) => {
      held.set(listen, undefined);
      return () => void held.delete(listen);
    },
    read: (session: Session | undefined, feed: Feed, subscription: string | undefined, reached: Reached) => {
      const listen = session === undefined ? undefined : named(session, feed, subscription);
      if (listen === undefined) return;
      const last = held.get(listen);
      if (last !== undefined && (last.logGeneration > reached.logGeneration || last.grant > reached.grant)) return;
      if (last !== undefined && last.logGeneration === reached.logGeneration && last.grant === reached.grant && last.sequence >= reached.sequence) return;
      held.set(listen, reached);
    },
    at: (session: Session | undefined, feed: Feed, subscription: string | undefined, now: Rank) => {
      const listen = session === undefined ? undefined : named(session, feed, subscription);
      const last = listen === undefined ? undefined : held.get(listen);
      return last !== undefined && last.logGeneration === now.logGeneration && last.grant === now.grant ? last.sequence : undefined;
    },
  };
};

export type Delivered = ReturnType<typeof makeDelivered>;

export const Delivered = Context.Reference<Delivered>("ownmcp/engine/Delivered", { defaultValue: makeDelivered });
