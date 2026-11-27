import { describe, expect, test } from "bun:test";
import { endMarker } from "./session.ts";
import { forwardOutput } from "./shim.ts";

const json = new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} })}\n`);

const forwarded = async (chunks: readonly Uint8Array[], ends: boolean) => {
  const written: Uint8Array[] = [];
  const readable = new ReadableStream<Uint8Array>({
    start: (controller) => {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (ends) controller.close();
    },
  });
  const result = await forwardOutput(
    readable,
    async (bytes) => {
      written.push(bytes.slice());
    },
    1_000,
  );
  return { result, written: Buffer.concat(written) };
};

describe("the output of the stdio shim", () => {
  test("writes the JSON of one chunk that ends with the end marker and ends the session", async () => {
    expect(await forwarded([Uint8Array.of(...json, endMarker)], false)).toEqual({ result: "ended", written: Buffer.from(json) });
  });

  test("counts a stream that ends without the end marker as a lost engine, after it wrote what arrived", async () => {
    expect(await forwarded([json], true)).toEqual({ result: "lost", written: Buffer.from(json) });
  });
});
