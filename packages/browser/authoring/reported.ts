import { Option, Schema } from "effect";

const Targets = Schema.decodeUnknownOption(
  Schema.Struct({
    targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, url: Schema.optionalKey(Schema.String), parentId: Schema.optionalKey(Schema.String), parentFrameId: Schema.optionalKey(Schema.String), openerId: Schema.optionalKey(Schema.String) })),
  }),
);

export const reportedTypes = [{ type: "iframe" }, { type: "worker" }, { type: "page" }, { type: "shared_worker" }, { type: "service_worker" }];

export interface Heard {
  readonly frames: ReadonlyMap<string, string | undefined>;
  readonly targets: ReadonlySet<string>;
  readonly counts: (target: string) => boolean;
}

const Tree = Schema.decodeUnknownOption(Schema.Struct({ frame: Schema.Struct({ id: Schema.String, url: Schema.optionalKey(Schema.String) }), childFrames: Schema.optionalKey(Schema.Array(Schema.Unknown)) }));

const web = /^https?:/u;

const originIn = (url = "") => (web.test(url) ? URL.parse(url)?.origin : undefined);

export const framesIn = (tree: unknown): ReadonlyArray<readonly [id: string, origin: string | undefined]> => {
  const read = Option.getOrUndefined(Tree(tree));
  return read === undefined ? [] : [[read.frame.id, originIn(read.frame.url)], ...(read.childFrames ?? []).flatMap(framesIn)];
};

export const unreported = (answer: unknown, { frames, targets, counts }: Heard): number => {
  const listed = Option.getOrUndefined(Targets(answer))?.targetInfos;
  if (listed === undefined) return 1;
  const own = new Set([...frames.keys(), ...targets]);
  const origins = new Set(frames.values());
  const isOwn = (type: string, url: string | undefined, above: object) => {
    const origin = originIn(url);
    if (type === "service_worker") return origin !== undefined && origins.has(origin);
    return type === "shared_worker" || Object.values(above).some((id) => own.has(id));
  };
  const missed = new Set<string>();
  let size: number;
  do {
    size = own.size;
    for (const { targetId, type, url, ...above } of listed) {
      if (targets.has(targetId) || counts(targetId) || missed.has(targetId)) continue;
      if (!isOwn(type, url, above)) continue;
      own.add(targetId);
      missed.add(targetId);
    }
  } while (own.size > size);
  return missed.size;
};
