import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { Effect, Exit } from "effect";
import { longestPart, smallPart } from "../test/turns.ts";
import { maskedPicture } from "./pixels.ts";
import type { View } from "./view.ts";

const view = (width: number, height: number): View => ({ x: 0, y: 0, left: 0, top: 0, width, height, unit: 1, zoom: 1, scale: 1 });

type Colour = readonly [red: number, green: number, blue: number];

const chunk = (type: string, body: Uint8Array) => {
  const [named, size, sum] = [Buffer.concat([Buffer.from(type, "latin1"), body]), Buffer.alloc(4), Buffer.alloc(4)];
  size.writeUInt32BE(body.length);
  sum.writeUInt32BE(crc32(named));
  return Buffer.concat([size, named, sum]);
};

const nearest = (left: number, above: number, corner: number) => [left, above, corner].toSorted((one, other) => Math.abs(left + above - corner - one) - Math.abs(left + above - corner - other))[0] ?? 0;

const filters = [() => 0, (left: number) => left, (_: number, above: number) => above, (left: number, above: number) => Math.floor((left + above) / 2), nearest];

const fileOf = (width: number, height: number, channels: 3 | 4, rows: Uint8Array, interlace = 0) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, channels === 4 ? 6 : 2, 0, 0, interlace], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("tEXt", Buffer.from("comment")), chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array())]).toString("base64");
};

const encoded = (width: number, height: number, channels: 3 | 4, colourAt: (x: number, y: number) => Colour, { filterOf = () => 0, interlace = 0 }: { readonly filterOf?: (row: number) => number; readonly interlace?: number } = {}) => {
  const byte = (x: number, y: number) => (x < 0 || y < 0 ? 0 : x % channels === 3 ? 255 : (colourAt(Math.floor(x / channels), y)[x % channels] ?? 0));
  const rows = Array.from({ length: height }, (_, y) => {
    const filter = filterOf(y);
    return Buffer.from([filter, ...Array.from({ length: width * channels }, (_cell, x) => byte(x, y) - (filters[filter] ?? (() => 0))(byte(x - channels, y), byte(x, y - 1), byte(x - channels, y - 1)))]);
  });
  return fileOf(width, height, channels, Buffer.concat(rows), interlace);
};

const coloursOf = (png: Uint8Array, width: number, height: number) => {
  const body = Buffer.from(png);
  const channels = body[25] === 6 ? 4 : 3;
  const rows = inflateSync(body.subarray(41, 41 + body.readUInt32BE(33)));
  return Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_cell, x) => [...rows.subarray(y * (width * channels + 1) + 1 + x * channels, y * (width * channels + 1) + 1 + (x + 1) * channels)].slice(0, 3)));
};

const painted = (x: number, y: number): Colour => [(x * 37 + y * 11) % 256, (x * 5 + y * 91) % 256, (x * y * 13) % 256];

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

describe("a masked picture", () => {
  for (const channels of [3, 4] as const)
    test(`keeps each pixel outside its areas, with ${channels} channels and every row filter`, async () => {
      const { png, width, height } = await run(maskedPicture(encoded(20, 15, channels, painted, { filterOf: (row) => row % 5 }), view(20, 15), [{ x: 6, y: 5, width: 4, height: 3 }]));
      const isCovered = (x: number, y: number) => x >= 4 && x < 12 && y >= 3 && y < 10;
      expect([width, height]).toEqual([20, 15]);
      expect(coloursOf(png, 20, 15)).toEqual(Array.from({ length: 15 }, (_, y) => Array.from({ length: 20 }, (_cell, x) => (isCovered(x, y) ? [128, 128, 128] : [...painted(x, y)]))));
    });

  test("covers an area at the scale of the picture and cuts it at the edge", async () => {
    const { png } = await run(maskedPicture(encoded(40, 30, 3, () => [255, 0, 0]), view(20, 15), [{ x: 15, y: -5, width: 100, height: 8 }]));
    const covered = coloursOf(png, 40, 30).flatMap((row, y) => row.flatMap(([red], x) => (red === 128 ? [[x, y]] : [])));
    expect([covered[0], covered.at(-1), covered.length]).toEqual([[26, 0], [39, 9], 140]);
  });

  test("covers 2 pixels around an area in a picture that is smaller than the page", async () => {
    const { png } = await run(maskedPicture(encoded(20, 15, 3, () => [255, 0, 0]), view(80, 60), [{ x: 40, y: 20, width: 8, height: 4 }]));
    const covered = coloursOf(png, 20, 15).flatMap((row, y) => row.flatMap(([red], x) => (red === 128 ? [[x, y]] : [])));
    expect([covered[0], covered.at(-1)]).toEqual([[8, 3], [13, 7]]);
  });

  test("holds nothing of the file but its pixels", async () => {
    const { png } = await run(maskedPicture(encoded(4, 4, 3, painted), view(4, 4), []));
    expect(Buffer.from(png).includes("comment")).toBe(false);
  });

  const marker = Buffer.from("a marker in the pixels");
  const marked = (x: number, y: number): Colour => [marker[(y * 8 + x) * 3] ?? 0, marker[(y * 8 + x) * 3 + 1] ?? 0, marker[(y * 8 + x) * 3 + 2] ?? 0];
  const whole = Buffer.from(encoded(8, 8, 3, marked), "base64");
  const packed = whole.indexOf("IDAT");

  test.each([
    ["no picture", Buffer.from("words")],
    ["a cut picture", whole.subarray(0, packed + 20)],
    ["a picture with a broken row", Buffer.from(encoded(8, 8, 3, marked, { filterOf: (row) => (row === 7 ? 9 : 0) }), "base64")],
    ["an interlaced picture", Buffer.from(encoded(8, 8, 3, marked, { interlace: 1 }), "base64")],
    ["packed bytes that are none", Buffer.concat([whole.subarray(0, packed + 4), Buffer.from("not packed at all"), whole.subarray(packed + 21)])],
    ["a picture of another shape than the view", Buffer.from(encoded(8, 30, 3, marked), "base64")],
  ])("fails for %s and says nothing of its pixels", async (_, png) => {
    const exit = await run(Effect.exit(maskedPicture(png.toString("base64"), view(8, 8), [])));
    const said = `${JSON.stringify(exit)} ${String(Exit.isFailure(exit) ? exit.cause : "")}`;
    expect({ failure: Exit.findErrorOption(exit), marker: said.includes("marker") }).toMatchObject({ failure: { value: { _tag: "NoPicture", reason: "failed" } }, marker: false });
  });

  test("masks a large picture in small parts, with a pause between them", async () => {
    const [width, height] = [2400, 1600];
    const rows = randomBytes(height * (width * 3 + 1));
    for (let row = 0; row < height; row += 1) rows[row * (width * 3 + 1)] = 4;
    const png = fileOf(width, height, 3, rows);
    expect(await longestPart(() => run(maskedPicture(png, view(width, height), [])))).toBeLessThan(smallPart);
  });
});
