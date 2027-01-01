import type { FeedChange, FeedEntity, FeedRead, FeedSnapshot } from "@ownmcp.dev/contracts/feed";

type Entity = { readonly sequence: number; readonly removed: boolean; readonly body: string | undefined; readonly isWhole: boolean };

type Place = { readonly position: string; readonly sequence: number; readonly logGeneration: number };

const keyOf = ({ kind, id }: { readonly kind: string; readonly id: string }) => JSON.stringify([kind, id]);

const bodyOf = (item: FeedEntity | FeedChange) => ("body" in item ? item.body : undefined);

const applied = (held: Map<string, Entity>, item: FeedEntity | FeedChange) => {
  const last = held.get(keyOf(item));
  if (last !== undefined && item.sequence <= last.sequence) return;
  const isWhole = !("skipped" in item);
  held.set(keyOf(item), { sequence: item.sequence, removed: item.removed, body: isWhole || item.removed ? bodyOf(item) : last?.body, isWhole });
};

export const feedClient = () => {
  let held = new Map<string, Entity>();
  let staged: Map<string, Entity> | undefined;
  let place: Place | undefined;
  let backwards = 0;
  const events: Array<number> = [];

  const snapshot = (page: FeedSnapshot) => {
    if (place !== undefined && page.logGeneration < place.logGeneration) return;
    staged ??= new Map();
    for (const entity of page.entities) applied(staged, entity);
    if (page.continuation !== null) return;
    held = staged;
    staged = undefined;
    place = page;
  };

  const read = (page: FeedRead) => {
    if (place === undefined || page.logGeneration !== place.logGeneration) return;
    let last = place.sequence;
    for (const item of page.items) {
      if (item.sequence <= last) backwards += 1;
      last = item.sequence;
      if (item._tag === "event") events.push(item.sequence);
      if (item._tag === "updated" || item.projection === "applied") applied(held, item);
    }
    if (page.sequence < last) backwards += 1;
    place = page;
  };

  const restart = () => {
    staged = undefined;
  };

  const contents = () => Object.fromEntries([...held].toSorted(([one], [other]) => (one < other ? -1 : 1)).map(([key, { removed, body, isWhole }]) => [key, removed ? null : isWhole ? body : { incomplete: body ?? null }]));

  return { snapshot, read, restart, contents, events, place: () => place, backwards: () => backwards };
};

export type FeedClient = ReturnType<typeof feedClient>;
