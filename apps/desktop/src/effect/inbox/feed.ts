import { Effect, Queue, Schema, Stream } from "effect";
import { Command, Query } from "effect/ui";
import { flush } from "../runtime.ts";
import { type Intent, save } from "../saved.ts";
import { items } from "#fixtures";
import { type Change, FixtureFeed, type Item } from "./fixture.ts";

export const feed = new FixtureFeed(items);

export const forgetIntentsOnRevocation = () => feed.onRevoked(() => save({ intents: [] }));

export const revocations = () => feed.revocationCount();

export const rememberIntents = (intents: ReadonlyArray<Intent>) => save({ intents: feed.hasGrant() ? intents : [] });

export const InboxItem = Schema.Struct({
  id: Schema.String,
  sender: Schema.String,
  subject: Schema.String,
  preview: Schema.String,
  received: Schema.Number,
  unread: Schema.Boolean,
});

export const InboxState = Schema.Struct({
  revoked: Schema.Boolean,
  revision: Schema.Number,
  reloads: Schema.Number,
  items: Schema.Array(InboxItem),
});

export type InboxState = typeof InboxState.Type;

const empty: InboxState = { revoked: false, revision: 0, reloads: 0, items: [] };

const revoked: InboxState = { revoked: true, revision: 0, reloads: 0, items: [] };

const newestFirst = (items: Iterable<Item>) => [...items].sort((a, b) => b.received - a.received || a.id.localeCompare(b.id));

const snapshotOf = (change: Extract<Change, { _tag: "Snapshot" }>, reloads: number): InboxState => ({
  revoked: false,
  revision: change.revision,
  reloads,
  items: newestFirst(change.items),
});

export const applyChange = (state: InboxState, change: Change, reload: () => Change): InboxState => {
  switch (change._tag) {
    case "Revoked":
      return revoked;
    case "Snapshot":
      return snapshotOf(change, state.reloads);
    case "Upsert": {
      if (change.revision <= state.revision) return state;
      if (change.revision !== state.revision + 1) {
        const fresh = reload();
        return fresh._tag === "Snapshot" ? snapshotOf(fresh, state.reloads + 1) : revoked;
      }
      const others = state.items.filter((item) => item.id !== change.item.id);
      return { ...state, revision: change.revision, items: newestFirst([...others, change.item]) };
    }
  }
};

const changes = Stream.callback<Change>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      feed.subscribe((change) => {
        Queue.offerUnsafe(queue, change);
        if (change._tag === "Revoked") flush();
      }),
    ),
    (stop) => Effect.sync(stop),
  ),
);

export class Inbox extends Query.StreamService<Inbox>()("ownmcp/Inbox", {
  args: { account: Schema.String },
  success: InboxState,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(() =>
    changes.pipe(
      Stream.takeUntil((change) => change._tag === "Revoked"),
      Stream.mapAccum(
        () => empty,
        (state, change) => {
          const next = applyChange(state, change, () => feed.snapshot());
          return [next, [next]] as const;
        },
      ),
    ),
  );
}

export const WriteOutcome = Schema.Literals(["stored", "unconfirmed", "refused", "revoked"]);

export class MarkItem extends Command.Service<MarkItem>()("ownmcp/MarkItem", {
  args: { id: Schema.String, unread: Schema.Boolean },
  success: WriteOutcome,
  mode: "queue",
  group: ["id"],
}) {
  static readonly layer = this.toLayer(({ id, unread }) =>
    Effect.suspend(() => {
      const revocations = feed.revocationCount();
      return Effect.promise(() => feed.write(id, unread)).pipe(
        Effect.map((written) =>
          feed.revocationCount() !== revocations
            ? ("revoked" as const)
            : written._tag === "Stored"
              ? ("stored" as const)
              : written._tag === "Lost"
                ? ("unconfirmed" as const)
                : ("refused" as const),
        ),
      );
    }),
  );
}
