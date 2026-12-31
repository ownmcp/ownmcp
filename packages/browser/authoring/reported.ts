import { Option, Schema } from "effect";

const Targets = Schema.decodeUnknownOption(
  Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, parentId: Schema.optionalKey(Schema.String), parentFrameId: Schema.optionalKey(Schema.String) })) }),
);

const Tree = Schema.decodeUnknownOption(Schema.Struct({ frame: Schema.Struct({ id: Schema.String }), childFrames: Schema.optionalKey(Schema.Array(Schema.Unknown)) }));

export const framesIn = (tree: unknown): ReadonlyArray<string> => {
  const read = Option.getOrUndefined(Tree(tree));
  return read === undefined ? [] : [read.frame.id, ...(read.childFrames ?? []).flatMap(framesIn)];
};

export const unreported = (answer: unknown, frames: ReadonlySet<string>, sessions: ReadonlyMap<string, string>): number => {
  const reported = new Set(sessions.values());
  const listed = Option.getOrUndefined(Targets(answer))?.targetInfos;
  if (listed === undefined) return 1;
  const own = new Set([...frames, ...reported]);
  let size: number;
  do {
    size = own.size;
    for (const { targetId, parentId = "", parentFrameId = "" } of listed) if (own.has(parentId) || own.has(parentFrameId)) own.add(targetId);
  } while (own.size > size);
  return listed.filter(({ targetId }) => own.has(targetId) && !reported.has(targetId)).length;
};
