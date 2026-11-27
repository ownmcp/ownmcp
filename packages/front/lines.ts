import { splitFrames } from "@ownmcp/protocol/interface";
import { Stream } from "effect";

export const maxLineBytes = 10 * 1024 * 1024;

const decoder = new TextDecoder();

const text = (frame: Uint8Array) => {
  const line = decoder.decode(frame.subarray(0, -1));
  return line.endsWith("\r") ? line.slice(0, -1) : line;
};

export const lines = <E>(bytes: Stream.Stream<Uint8Array, E>, limit = maxLineBytes) =>
  splitFrames(bytes, limit).pipe(
    Stream.map(text),
    Stream.filter((line) => line.trim() !== ""),
  );
