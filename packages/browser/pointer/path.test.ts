import { describe, expect, test } from "bun:test";
import { inflateRawSync } from "node:zlib";
import recorded from "./movements.json" with { type: "json" };
import { type Asked, type Path, pathTo } from "./path.ts";

const view = { width: 1_280, height: 800 };
const target = { left: 700, top: 420, width: 120, height: 32 };
const asked: Asked = { from: { x: 90, y: 110 }, target, view, within: 10_000, habits: 1, seed: 1, used: [] };
const seeds = Array.from({ length: 60 }, (_, seed) => seed);
const pathsOf = (change: Partial<Asked> = {}) => seeds.map((seed) => pathTo({ ...asked, habits: seed % 9, seed, ...change }));
const endOf = ({ steps }: Path) => steps.at(-1) ?? steps[0];
const took = (path: Path) => endOf(path).at + path.rest + path.hold;
const middle = (values: readonly number[]) => values.toSorted((one, other) => one - other)[Math.floor(values.length / 2)] ?? 0;
const isInside = ({ x, y }: { readonly x: number; readonly y: number }, { left, top, width, height }: Asked["target"]) => x >= left && x < left + width && y >= top && y < top + height;

const edges: ReadonlyArray<readonly [name: string, change: Omit<Partial<Asked>, "from"> & { readonly from?: Asked["from"] | undefined }]> = [
  ["a wide target", {}],
  ["one pixel", { target: { left: 640, top: 300, width: 1, height: 1 } }],
  ["a target that is partly outside the view", { target: { left: 1_250, top: 780, width: 200, height: 90 } }],
  ["a target in a corner", { target: { left: 0, top: 0, width: 12, height: 12 } }],
  ["a target right beside the pointer", { from: { x: 690, y: 430 } }],
  ["no last place", { from: undefined }],
  ["a target farther away than any recording", { view: { width: 3_840, height: 2_160 }, target: { left: 3_700, top: 2_000, width: 60, height: 20 } }],
];

const recordedMovements = () => {
  const bytes = inflateRawSync(Buffer.from(recorded.packed, "base64")).values();
  const next = () => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = bytes.next().value ?? 0;
      value += (byte & 127) * scale;
      if (byte < 128) return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
    }
  };
  return Array.from({ length: next() }, () => {
    const movements = Array.from({ length: next() }, () => Array.from({ length: next() }, () => ({ after: next(), x: next(), y: next() })));
    for (let left = next(); left > 0; left -= 1) [next(), next()];
    return movements;
  }).flat();
};

describe("pathTo", () => {
  test.each(edges)("ends inside %s and keeps every step in the view, in whole pixels and in the order of time", (_, change) => {
    const box = change.target ?? target;
    const { from, ...rest } = { ...asked, ...change };
    for (const path of seeds.map((seed) => pathTo({ ...rest, ...(from === undefined ? {} : { from }), habits: seed % 9, seed }))) {
      expect(isInside(endOf(path), box)).toBe(true);
      expect(path.steps.every((step) => Number.isInteger(step.x) && Number.isInteger(step.y) && isInside(step, { left: 0, top: 0, ...rest.view }))).toBe(true);
      expect(path.steps.every(({ at }, index) => at >= 0 && at > (path.steps[index - 1]?.at ?? -1))).toBe(true);
    }
  });

  test.each([0, 20, 250, 900, 2_500])("takes at most the %i ms it may take, with the pause and the press", (within) => {
    for (const path of pathsOf({ within })) {
      expect(took(path)).toBeLessThanOrEqual(within);
      expect(isInside(endOf(path), target)).toBe(true);
    }
  });

  test("takes at most 6.8 s and holds the button for at most 300 ms when nobody limits it", () => {
    for (const path of pathsOf({ within: 60_000 })) {
      expect(took(path)).toBeLessThanOrEqual(6_800);
      expect(path.hold).toBeLessThanOrEqual(300);
    }
  });

  test("answers with one step for a pointer that is on the target, a part narrower than a pixel and no time", () => {
    const changes: ReadonlyArray<Partial<Asked>> = [{ from: { x: 720, y: 430 } }, { from: { x: 700, y: 300 }, target: { left: 700.2, top: 300.3, width: 0.4, height: 0.4 } }, { within: 0 }];
    expect(changes.map((change) => new Set(pathsOf(change).map(({ steps }) => steps.length)))).toEqual(changes.map(() => new Set([1])));
  });

  test("needs less time for a short way than for a long one", () => {
    const timeOf = (x: number) => middle(pathsOf({ from: { x, y: 430 } }).map((path) => endOf(path).at));
    expect(timeOf(680)).toBeLessThan(timeOf(20) * 0.7);
  });

  const sharesIn = (box: Asked["target"], change: Partial<Asked> = {}) =>
    Array.from({ length: 400 }, (_, seed) => endOf(pathTo({ ...asked, within: 0, habits: seed % 20, seed, ...change, target: box }))).map(({ x, y }) => ({ x: (x - box.left) / (box.width / 2) - 1, y: (y - box.top) / (box.height / 2) - 1 }));
  const spreadOf = (values: readonly number[]) => Math.sqrt(values.reduce((sum, value) => sum + value ** 2, 0) / values.length);

  test.each([
    ["a small button", { left: 600, top: 300, width: 30, height: 30 }],
    ["a wide button", { left: 300, top: 300, width: 420, height: 36 }],
  ])("spreads the presses over %s like people, in proportion to its width and height", (_, box) => {
    const shares = sharesIn(box);
    for (const spread of [spreadOf(shares.map(({ x }) => x)), spreadOf(shares.map(({ y }) => y))]) {
      expect(spread).toBeGreaterThan(0.33);
      expect(spread).toBeLessThan(0.44);
    }
  });

  test.each([
    ["a round button", 160, 40, 2],
    ["a button of 14 px", 14, 14, 2],
    ["a large area", 400, 300, 14],
  ])("keeps away from the edge and the round corners of %s, also when the pointer is on it already", (_, width, height, least) => {
    const box = { left: 300, top: 300, width, height };
    const round = Math.min(width, height) / 2;
    for (const from of [{ x: 90, y: 110 }, { x: 301, y: 301 }])
      for (const { x, y } of sharesIn(box, { from })) {
        const [across, down] = [Math.abs(x) * (width / 2), Math.abs(y) * (height / 2)];
        expect(Math.hypot(Math.max(0, across - width / 2 + round), Math.max(0, down - height / 2 + round))).toBeLessThanOrEqual(round - least + 0.75);
      }
  });

  test("takes the middle of a side shorter than 12 px", () => {
    const ends = Array.from({ length: 60 }, (_, seed) => endOf(pathTo({ ...asked, seed, habits: seed, target: { left: 600, top: 300, width: 80, height: 10 } })));
    expect(new Set(ends.map(({ y }) => y))).toEqual(new Set([305]));
    expect(new Set(ends.map(({ x }) => x)).size).toBeGreaterThan(20);
  });

  test("keeps the spread of an installation and gives another one its own", () => {
    const box = { left: 300, top: 200, width: 400, height: 400 };
    const spreadFor = (habits: number, from: number) => spreadOf(Array.from({ length: 1_500 }, (_, seed) => endOf(pathTo({ ...asked, within: 0, target: box, habits, seed: from + seed }))).flatMap(({ x, y }) => [(x - 500) / 200, (y - 400) / 200]));
    const early = Array.from({ length: 12 }, (_, habits) => spreadFor(habits, 0));
    const late = early.map((_, habits) => spreadFor(habits, 50_000));
    expect(Math.max(...early.map((spread, habits) => Math.abs(spread - (late[habits] ?? 0))))).toBeLessThan(0.03);
    expect(Math.max(...early) - Math.min(...early)).toBeGreaterThan(0.06);
  });

  test("gives the same path for the same question and another one for each press", () => {
    expect(pathTo(asked)).toEqual(pathTo(asked));
    expect(new Set(pathsOf({ habits: 1 }).map((path) => JSON.stringify(path))).size).toBe(seeds.length);
  });

  const pressed = (count: number, change: Partial<Asked> = {}) => {
    const used: number[] = [];
    return Array.from({ length: count }, (_, seed) => {
      const { movement } = pathTo({ ...asked, ...change, seed, used });
      if (movement !== undefined) used.push(movement);
      return movement;
    });
  };

  test("takes each movement once while another one fits", () => {
    expect(new Set(pressed(300)).size).toBe(300);
  });

  test("takes the movement used longest ago once none is left", () => {
    const next = (used: readonly number[]) => pathTo({ ...asked, within: 330, used }).movement ?? -1;
    const used: number[] = [];
    while (!used.includes(next(used))) used.push(next(used));
    expect(used.length).toBeGreaterThan(20);
    expect(next(used)).toBe(used[0] ?? -1);
    expect(next([...used.slice(1), ...used.slice(0, 1)])).toBe(used[1] ?? -1);
  });

  test("names no movement for a single step", () => {
    expect(pathTo({ ...asked, within: 0 }).movement).toBeUndefined();
  });

  test("keeps the uneven times of a person and bends its way", () => {
    for (const { steps } of pathsOf().filter((path) => path.steps.length > 12)) {
      const gaps = new Set(steps.slice(1).map(({ at }, index) => at - (steps[index]?.at ?? 0)));
      expect(gaps.size).toBeGreaterThan(2);
    }
    const away = pathsOf().map((path) => {
      const [end, from] = [endOf(path), { x: 90, y: 110 }];
      const span = Math.hypot(end.x - from.x, end.y - from.y);
      return Math.max(...path.steps.map(({ x, y }) => Math.abs((x - from.x) * (end.y - from.y) - (y - from.y) * (end.x - from.x)) / span));
    });
    expect(middle(away)).toBeGreaterThan(8);
  });

  test("moves each step by at most three pixels from the step the person made", () => {
    const movements = recordedMovements();
    const size = (one: number, other: number) => Math.abs(Math.abs(one) - Math.abs(other));
    for (const { movement, steps } of pathsOf()) {
      const places = new Map(steps.map((step) => [step.at, step]));
      let [at, met, last] = [0, 0, { x: 90, y: 110 }];
      for (const { after, x, y } of movements[movement ?? -1] ?? []) {
        at += after;
        met += places.has(at) ? 1 : 0;
        const place = places.get(at) ?? last;
        expect(Math.max(size(place.x - last.x, x), size(place.y - last.y, y))).toBeLessThanOrEqual(3);
        last = place;
      }
      expect(met).toBe(steps.length);
    }
  });

  test("has habits that differ between installations", () => {
    const timesOf = (habits: number) => middle(Array.from({ length: 150 }, (_, seed) => endOf(pathTo({ ...asked, habits, seed })).at));
    const times = Array.from({ length: 12 }, (_, habits) => timesOf(habits));
    expect(Math.max(...times)).toBeGreaterThan(Math.min(...times) * 1.25);
  });
});
