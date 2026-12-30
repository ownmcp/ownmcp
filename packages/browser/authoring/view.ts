import { Effect, Schema } from "effect";
import { failed, type NoPicture } from "./no-picture.ts";

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface View extends Box {
  readonly left: number;
  readonly top: number;
  readonly unit: number;
  readonly zoom: number;
  readonly scale: number;
}

export interface Clip extends Box {
  readonly scale: number;
}

const Metrics = Schema.decodeUnknownEffect(
  Schema.Struct({
    layoutViewport: Schema.Struct({ clientWidth: Schema.Number }),
    cssVisualViewport: Schema.Struct({
      offsetX: Schema.Number,
      offsetY: Schema.Number,
      pageX: Schema.Number,
      pageY: Schema.Number,
      clientWidth: Schema.Number,
      clientHeight: Schema.Number,
      scale: Schema.Number,
      zoom: Schema.optionalKey(Schema.Number),
    }),
  }),
);

const mostPixels = 2_500_000;

export const viewOf = (metrics: unknown): Effect.Effect<View, NoPicture> =>
  Effect.gen(function* () {
    const { layoutViewport, cssVisualViewport } = yield* Effect.mapError(Metrics(metrics), () => failed);
    const { offsetX: left, offsetY: top, pageX: x, pageY: y, clientWidth: width, clientHeight: height, scale, zoom = 1 } = cssVisualViewport;
    const unit = layoutViewport.clientWidth / (width * scale);
    if (![unit, zoom, scale, width, height].every((value) => value > 0 && value < Infinity)) return yield* failed;
    return { x, y, left, top, width, height, scale, unit, zoom };
  });

const scaleFor = (across: number, down: number) => {
  if (Math.ceil(across) * Math.ceil(down) <= mostPixels) return 1;
  const [half, area] = [(across + down) / 2, across * down];
  return (Math.sqrt(half * half + area * (mostPixels - 1)) - half) / area;
};

export const clipOf = ({ x, y, width, height, unit, zoom }: View): Clip => ({ x: x * zoom, y: y * zoom, width: width * zoom, height: height * zoom, scale: scaleFor(width * unit, height * unit) });
