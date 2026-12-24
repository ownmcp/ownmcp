import { describe, expect, test } from "bun:test";
import { endMarker } from "./session.ts";
import { forwardOutput, readAhead } from "./shim.ts";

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

describe("the input of the stdio shim", () => {
  test("reaches the engine complete and in order, with what the assistant sent before, during and after the connection", async () => {
    const source = new TransformStream<Uint8Array, Uint8Array>();
    const assistant = source.writable.getWriter();
    const send = (text: string) => assistant.write(new TextEncoder().encode(text));
    const input = readAhead(source.readable);
    await send("first ");
    await send("second ");
    const arrived: Uint8Array[] = [];
    const forwarded = input.forward(async (chunk) => {
      await Bun.sleep(arrived.length === 0 ? 50 : 0);
      arrived.push(chunk);
    });
    await send("third ");
    await send("fourth");
    await assistant.close();
    await forwarded;
    expect(Buffer.concat(arrived).toString()).toBe("first second third fourth");
  });

  test("tells that the assistant closed it before any connection", async () => {
    const source = new TransformStream<Uint8Array, Uint8Array>();
    const input = readAhead(source.readable);
    const assistant = source.writable.getWriter();
    await assistant.write(json);
    const before = await Promise.race([input.ended.then(() => "ended"), Bun.sleep(20).then(() => "open")]);
    await assistant.close();
    expect({ before, after: await input.ended.then(() => "ended") }).toEqual({ before: "open", after: "ended" });
  });
});
