import { Deferred, Duration, Effect, Exit } from "effect";
import type { Principal } from "@ownmcp.dev/contracts/grant";
import { heldBy, type Leaving } from "@ownmcp.dev/front/leaving";
import type { Carrier } from "../events/authority.ts";

export const pieceBytes = 65_536;

export const lastPieceBytes = 32_768;

export const leavesWithin = Duration.seconds(1);

const space = 0x20;

export const paddingFor = (length: number) => new Uint8Array(Math.max(0, lastPieceBytes - length)).fill(space);

export function* piecesOf(bytes: Uint8Array) {
  const first = bytes.length % pieceBytes || pieceBytes;
  if (bytes.length > pieceBytes) yield bytes.subarray(0, first);
  for (let from = bytes.length > pieceBytes ? first : 0; from < bytes.length; from += pieceBytes) yield bytes.subarray(from, from + pieceBytes);
}

export type Source = Uint8Array | ReadableStream<Uint8Array>;

export type OwnedBody = { readonly body: ReadableStream<Uint8Array>; readonly cut: () => void; readonly left: () => void };

export type BodyOwner = { readonly admits: () => boolean; readonly isHeld: () => boolean; readonly over: () => void };

const afterThisTurn = () => new Promise<void>((resolve) => void setImmediate(resolve));

export const ownBody = (source: Source, { admits, isHeld, over }: BodyOwner): OwnedBody => {
  const reader = source instanceof Uint8Array ? undefined : source.getReader();
  let breakOff: (() => void) | undefined;
  let isOver = false;
  async function* pieces() {
    if (source instanceof Uint8Array) yield* piecesOf(source.length < lastPieceBytes ? Buffer.concat([source, paddingFor(source.length)]) : source);
    if (reader === undefined) return;
    for (let read = await reader.read(); !read.done; read = await reader.read()) yield* piecesOf(read.value);
    if (isHeld()) yield paddingFor(0);
  }
  const finish = () => {
    if (isOver) return false;
    isOver = true;
    void reader?.cancel().catch(() => undefined);
    over();
    return true;
  };
  const cut = () => {
    if (finish()) breakOff?.();
  };
  const give = async (direct: ReadableStreamDirectController) => {
    try {
      for await (const piece of pieces()) {
        if (isOver) return;
        if (!admits()) return cut();
        await direct.write(piece);
      }
    } catch {
      return cut();
    }
    if (finish()) void direct.end();
  };
  const pull = (direct: ReadableStreamDirectController) =>
    new Promise<void>((resolve, reject) => {
      void afterThisTurn().then(() => {
        breakOff = () => reject();
        if (isOver) breakOff();
        else void give(direct).then(resolve, reject);
      });
    });
  return { body: new ReadableStream<Uint8Array>({ type: "direct", pull, cancel: () => void finish() }), cut, left: () => void finish() };
};

export const answerCarrier = (principal: Principal, within: Duration.Input = leavesWithin) => {
  const leavings: Array<Leaving> = [];
  const { call, close } = heldBy(leavings);
  const opened = Deferred.makeUnsafe<OwnedBody>();
  let isCut = false;
  const cut = () => {
    isCut = true;
    if (Deferred.isDoneUnsafe(opened)) Effect.runSync(Deferred.await(opened)).cut();
  };
  const carrier: Carrier = {
    principal,
    lost: Deferred.makeUnsafe<void>(),
    taken: () => undefined,
    fence: () => Effect.andThen(Deferred.await(opened), Effect.andThen(Effect.sleep(within), Effect.sync(cut))),
    cut: Effect.sync(cut),
  };
  return {
    call,
    carrier,
    isHeld: () => leavings.length > 0,
    close,
    end: () => {
      close();
      for (const { end } of leavings) end();
    },
    opened: (owned: OwnedBody) => {
      Deferred.doneUnsafe(opened, Exit.succeed(owned));
      if (isCut) owned.cut();
    },
  };
};

export type AnswerCarrier = ReturnType<typeof answerCarrier>;
