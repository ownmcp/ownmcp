import { crc32, deflate, inflate } from "node:zlib";
import { Effect } from "effect";
import { failed, NoPicture } from "./no-picture.ts";
import { makePause, type Pause } from "./pause.ts";
import type { Box, View } from "./view.ts";

export interface MaskedPicture {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
}

interface Raster {
  readonly width: number;
  readonly height: number;
  readonly channels: 3 | 4;
  readonly rows: Buffer;
}

const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const margin = 2;

const plain = 0x80;

const opaque = 0xff;

const compression = 6;

const channelsOf: Readonly<Record<number, 3 | 4>> = { 2: 3, 6: 4 };

const strideOf = ({ width, channels }: Pick<Raster, "width" | "channels">) => 1 + width * channels;

const chunksIn = (png: Buffer): ReadonlyArray<{ readonly type: string; readonly body: Buffer }> => {
  const chunks = [];
  for (let at = signature.length; at < png.length; ) {
    const length = png.readUInt32BE(at);
    chunks.push({ type: png.toString("latin1", at + 4, at + 8), body: png.subarray(at + 8, at + 8 + length) });
    at += length + 12;
  }
  return chunks;
};

const inflated = (packed: Buffer, size: number) =>
  Effect.callback<Buffer, NoPicture>((resume) => inflate(packed, { maxOutputLength: size }, (error, rows) => resume(error === null && rows.length === size ? Effect.succeed(rows) : Effect.fail(failed))));

const deflated = (rows: Buffer) => Effect.callback<Buffer, NoPicture>((resume) => deflate(rows, { level: compression }, (error, packed) => resume(error === null ? Effect.succeed(packed) : Effect.fail(failed))));

const nearest = (left: number, above: number, corner: number) => {
  const [toLeft, toAbove, toCorner] = [Math.abs(above - corner), Math.abs(left - corner), Math.abs(left + above - 2 * corner)];
  if (toLeft <= toAbove && toLeft <= toCorner) return left;
  return toAbove <= toCorner ? above : corner;
};

const predictors: ReadonlyArray<(left: number, above: number, corner: number) => number> = [() => 0, (left) => left, (_, above) => above, (left, above) => (left + above) >> 1, nearest];

const unfiltered = ({ height, rows, ...raster }: Raster, pause: Pause) =>
  Effect.gen(function* () {
    const [stride, { channels }] = [strideOf(raster), raster];
    for (let start = 0; start < height * stride; start += stride) {
      const predicted = predictors[rows[start] ?? predictors.length];
      if (predicted === undefined) return yield* failed;
      for (let at = start + 1; at < start + stride; at += 1) {
        const isFirst = at <= start + channels;
        const [left, above] = [isFirst ? 0 : (rows[at - channels] ?? 0), start === 0 ? 0 : (rows[at - stride] ?? 0)];
        rows[at] = (rows[at] ?? 0) + predicted(left, above, isFirst || start === 0 ? 0 : (rows[at - stride - channels] ?? 0));
      }
      rows[start] = 0;
      yield* pause;
    }
  });

const rasterOf = (data: string, pause: Pause) =>
  Effect.gen(function* () {
    const png = Buffer.from(data, "base64");
    const chunks = png.subarray(0, signature.length).equals(signature) ? chunksIn(png) : [];
    const header = chunks.find(({ type }) => type === "IHDR")?.body;
    if (header === undefined) return yield* failed;
    const [width, height, depth, colour, interlace] = [header.readUInt32BE(0), header.readUInt32BE(4), header[8], header[9] ?? 0, header[12]];
    const channels = channelsOf[colour];
    if (channels === undefined || depth !== 8 || interlace !== 0) return yield* failed;
    const rows = yield* inflated(Buffer.concat(chunks.flatMap(({ type, body }) => (type === "IDAT" ? [body] : []))), height * strideOf({ width, channels }));
    const raster: Raster = { width, height, channels, rows };
    yield* unfiltered(raster, pause);
    return raster;
  });

const covered = ({ width, height, channels, rows }: Raster, view: View, box: Box, pause: Pause) =>
  Effect.gen(function* () {
    const spanned = (from: number, size: number, scale: number, limit: number) => {
      const around = Math.max(margin, margin * scale);
      const within = (position: number) => Math.min(limit, Math.max(0, position));
      return [within(Math.floor(from * scale - around)), within(Math.ceil((from + size) * scale + around))] as const;
    };
    const [left, right] = spanned(box.x, box.width, width / view.width, width);
    const [top, bottom] = spanned(box.y, box.height, height / view.height, height);
    const colour = Buffer.alloc((right - left) * channels, Buffer.from([plain, plain, plain, opaque].slice(0, channels)));
    for (let row = top; row < bottom && right > left; row += 1) {
      colour.copy(rows, row * strideOf({ width, channels }) + 1 + left * channels);
      yield* pause;
    }
  });

const chunk = (type: string, body: Buffer) => {
  const written = Buffer.alloc(body.length + 12);
  written.writeUInt32BE(body.length, 0);
  written.write(type, 4, "latin1");
  body.copy(written, 8);
  written.writeUInt32BE(crc32(written.subarray(4, 8 + body.length)), 8 + body.length);
  return written;
};

const pngOf = ({ width, height, channels, rows }: Raster) =>
  Effect.map(deflated(rows), (packed) => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.set([8, channels === 4 ? 6 : 2], 8);
    return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", packed), chunk("IEND", Buffer.alloc(0))]);
  });

const isOf = ({ width, height }: Raster, view: View) => Math.abs(height - (view.height * width) / view.width) <= 1 + view.height / view.width;

export const maskedPicture = (data: string, view: View, boxes: ReadonlyArray<Box>): Effect.Effect<MaskedPicture, NoPicture> =>
  Effect.gen(function* () {
    const pause = makePause();
    const raster = yield* rasterOf(data, pause);
    if (!isOf(raster, view)) return yield* failed;
    for (const box of boxes) yield* covered(raster, view, box, pause);
    return { png: yield* pngOf(raster), width: raster.width, height: raster.height };
  }).pipe(Effect.catchDefect(() => Effect.fail(failed)));
