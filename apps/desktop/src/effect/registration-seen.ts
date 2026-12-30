import { Effect, Stream, SubscriptionRef } from "effect";
import { loadSaved, save } from "./saved.ts";

export type Held = { readonly seen: ReadonlyArray<string>; readonly listed: ReadonlyArray<string>; readonly read: number };

export const unseenIn = ({ seen, listed }: Held) => listed.filter((clientId) => !seen.includes(clientId));

export const withList = (held: Held, listed: ReadonlyArray<string>, read: number): Held => (read < held.read ? held : { seen: held.seen.filter((clientId) => listed.includes(clientId)), listed, read });

export const withOpened = (held: Held, clientId: string): Held => (held.seen.includes(clientId) ? held : { ...held, seen: [...held.seen, clientId] });

const store = Effect.runSync(SubscriptionRef.make<Held>({ seen: loadSaved().seen ?? [], listed: [], read: 0 }));

const change = (next: (held: Held) => Held) =>
  SubscriptionRef.modify(store, (held) => {
    const after = next(held);
    const changed = after.seen.length !== held.seen.length;
    if (changed) save({ seen: after.seen });
    return [changed, after] as const;
  });

let reads = 0;

export const nextRead = () => (reads += 1);

export const noteListed = (listed: ReadonlyArray<string>, read: number) => Effect.asVoid(change((held) => withList(held, listed, read)));

export const noteOpened = (clientId: string) => change((held) => withOpened(held, clientId));

export const unseen = Stream.map(SubscriptionRef.changes(store), unseenIn);

export const anyUnseen = Stream.changes(Stream.map(unseen, (clientIds) => clientIds.length > 0));
