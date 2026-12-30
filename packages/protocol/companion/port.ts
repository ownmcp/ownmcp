import { Result, Schema } from "effect";
import type { Message, ToDesktop, ToExtension } from "./messages.ts";

export class FirstMessageRefused extends Schema.TaggedError<FirstMessageRefused>()("FirstMessageRefused", {}) {}

export class MessageDiscarded extends Schema.TaggedError<MessageDiscarded>()("MessageDiscarded", { reason: Schema.Literals(["generation", "repeated"]) }) {}

export type Port<M extends Message> = {
  readonly generation: () => string | undefined;
  readonly accept: (message: M) => Result.Result<M, FirstMessageRefused | MessageDiscarded>;
};

const open = <M extends Message>(known: string | undefined): Port<M> => {
  const used = new Set<number>();
  let generation = known;
  return {
    generation: () => generation,
    accept: (message) => {
      if (generation === undefined && message.tag !== "status") return Result.fail(new FirstMessageRefused({}));
      generation ??= message.generation;
      if (message.generation !== generation) return Result.fail(new MessageDiscarded({ reason: "generation" }));
      if (message.kind !== "call") return Result.succeed(message);
      if (used.has(message.id)) return Result.fail(new MessageDiscarded({ reason: "repeated" }));
      used.add(message.id);
      return Result.succeed(message);
    },
  };
};

export const openDesktopPort = () => open<ToDesktop>(undefined);

export const openExtensionPort = (generation: string) => open<ToExtension>(generation);
