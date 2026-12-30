import { expect, test } from "bun:test";
import { clipOf } from "./view.ts";

const window = { x: 30, y: 60, left: 0, top: 0, scale: 1 };

test("a window of up to 2.5 million pixels is taken as it is", () => {
  expect(clipOf({ ...window, width: 1280, height: 900, unit: 1, zoom: 1 })).toEqual({ x: 30, y: 60, width: 1280, height: 900, scale: 1 });
});

test.each([
  [2560, 1440, 1, 1],
  [1920, 1080, 2, 1],
  [1280, 720, 3, 1.5],
])("a window of %d by %d at a unit of %d is taken with less than 2.5 million pixels", (width, height, unit, zoom) => {
  const clip = clipOf({ ...window, width, height, unit, zoom });
  const pixels = Math.ceil((clip.width * clip.scale * unit) / zoom) * Math.ceil((clip.height * clip.scale * unit) / zoom);
  expect([pixels <= 2_500_000, pixels > 2_400_000]).toEqual([true, true]);
});
