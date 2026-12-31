import { Option, Schema } from "effect";

const Targets = Schema.decodeUnknownOption(
  Schema.Struct({
    targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, parentId: Schema.optionalKey(Schema.String), parentFrameId: Schema.optionalKey(Schema.String), openerId: Schema.optionalKey(Schema.String) })),
  }),
);

export const reportedTypes = [{ type: "iframe" }, { type: "worker" }, { type: "page" }, { type: "shared_worker" }];

export interface Heard {
  readonly frames: ReadonlySet<string>;
  readonly targets: ReadonlySet<string>;
  readonly counts: (target: string) => boolean;
}

const Tree = Schema.decodeUnknownOption(Schema.Struct({ frame: Schema.Struct({ id: Schema.String }), childFrames: Schema.optionalKey(Schema.Array(Schema.Unknown)) }));

export const framesIn = (tree: unknown): ReadonlyArray<string> => {
  const read = Option.getOrUndefined(Tree(tree));
  return read === undefined ? [] : [read.frame.id, ...(read.childFrames ?? []).flatMap(framesIn)];
};

export const unreported = (answer: unknown, { frames, targets, counts }: Heard): number => {
  const listed = Option.getOrUndefined(Targets(answer))?.targetInfos;
  if (listed === undefined) return 1;
  const own = new Set([...frames, ...targets]);
  const missed = new Set<string>();
  let size: number;
  do {
    size = own.size;
    for (const { targetId, type, ...above } of listed) {
      if (targets.has(targetId) || counts(targetId) || missed.has(targetId)) continue;
      if (type !== "shared_worker" && !Object.values(above).some((id) => own.has(id))) continue;
      own.add(targetId);
      missed.add(targetId);
    }
  } while (own.size > size);
  return missed.size;
};
