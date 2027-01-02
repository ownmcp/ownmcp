import { Stream } from "effect";
import { FrameTooLarge } from "./errors.ts";

export const frameBudget = 16 * 1024 * 1024;

const joined = (parts: ReadonlyArray<Uint8Array>) => {
  const whole = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    whole.set(part, offset);
    offset += part.length;
  }
  return whole;
};

const edge = 1024;

const beginning = /^\{(?:"id":(\d+)|"method":"(Network|Page|Preload)\.([A-Za-z]+)"),(?:"params":\{"requestId":"([\w.-]+)",)?/u;

const ending = /,"sessionId":"([0-9A-F]{32})"\}$/u;

const latin = new TextDecoder("latin1");

export type SkippedEvent = { readonly method: `${"Network" | "Page" | "Preload"}.${string}`; readonly sessionId: string; readonly skipped: true; readonly requestId?: string; readonly params?: undefined };

export type Skipped = { readonly id: number } | SkippedEvent;

const skippedOf = ([, id, domain, event, requestId]: RegExpExecArray, tail: Uint8Array): Skipped | undefined => {
  if (id !== undefined) return { id: Number(id) };
  const sessionId = ending.exec(latin.decode(tail))?.[1];
  return sessionId === undefined ? undefined : { method: `${domain === "Page" || domain === "Preload" ? domain : "Network"}.${event}`, sessionId, skipped: true, ...(requestId === undefined ? {} : { requestId }) };
};

export const nulFrames =
  (budget: number) =>
  <E, R>(bytes: Stream.Stream<Uint8Array, E, R>): Stream.Stream<Uint8Array | Skipped, E | FrameTooLarge, R> =>
    Stream.suspend(() => {
      let held: Array<Uint8Array> = [];
      let size = 0;
      let head: RegExpExecArray | undefined;
      return Stream.flatMap(bytes, (chunk) => {
        const frames: Array<Uint8Array | Skipped> = [];
        const failed = () => Stream.concat(Stream.fromIterable(frames), Stream.fail(new FrameTooLarge({ budget })));
        for (let start = 0; start < chunk.length; ) {
          const end = chunk.indexOf(0, start);
          const part = chunk.subarray(start, end === -1 ? chunk.length : end);
          start += part.length + 1;
          size += part.length;
          held.push(head === undefined ? part : part.subarray(-edge));
          if (size > budget) {
            const kept = joined(held);
            head ??= beginning.exec(latin.decode(kept.subarray(0, edge))) ?? undefined;
            if (head === undefined) return failed();
            held = [kept.slice(-edge)];
          }
          if (end === -1) {
            if (size <= budget) held[held.length - 1] = part.slice();
            break;
          }
          const whole = joined(held);
          const frame = head === undefined ? whole : skippedOf(head, whole);
          if (frame === undefined) return failed();
          frames.push(frame);
          [held, size, head] = [[], 0, undefined];
        }
        return Stream.fromIterable(frames);
      });
    });

export const nulFrame = (message: unknown) => new TextEncoder().encode(`${JSON.stringify(message)}\0`);
