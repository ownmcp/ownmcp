import { inflateRawSync } from "node:zlib";
import recorded from "./movements.json" with { type: "json" };

export const { collection } = recorded;

export type Place = { readonly x: number; readonly y: number };

export type Box = { readonly left: number; readonly top: number; readonly width: number; readonly height: number };

export type Path = { readonly steps: readonly [Step, ...Step[]]; readonly rest: number; readonly hold: number; readonly movement?: number };

export type Step = Place & { readonly at: number };

export type Asked = {
  readonly from?: Place;
  readonly target: Box;
  readonly view: { readonly width: number; readonly height: number };
  readonly within: number;
  readonly habits: number;
  readonly seed: number;
  readonly used: readonly number[];
};

export type Press = Omit<Asked, "habits" | "seed" | "used">;

export type PathTo = (asked: Asked) => Path;

type Movement = { readonly number: number; readonly donor: number; readonly steps: readonly Step[]; readonly end: Step; readonly span: number; readonly angle: number };

type Pause = { readonly donor: number; readonly rest: number; readonly hold: number };

const preferred = 6;

const foreign = 0.5;

const near = 8;

const pixels = 3;

const stretched = 10;

const looked = 200;

const nearby = 24;

const shortest = 8;

const frame = 16;

const plainHold = 60;

const spread = { clicks: 0.44, people: 0.1 };

const reach = 0.9;

const edge = 2;

const smallest = 12;

const clamped = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

const randomOf = (...parts: readonly number[]) => {
  let state = parts.reduce((held, part) => Math.imul(held ^ (part >>> 0), 0x9e3779b1) ^ (held >>> 15), 0x2545f491) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};

type Random = ReturnType<typeof randomOf>;

const read = () => {
  const bytes = inflateRawSync(Buffer.from(recorded.packed, "base64"));
  let at = 0;
  const next = () => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = bytes[at++] ?? 0;
      value += (byte & 127) * scale;
      if (byte < 128) return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
    }
  };
  const movements: Movement[] = [];
  const pauses: Pause[] = [];
  const donors = Array.from({ length: next() }, (_, donor) => donor);
  for (const donor of donors) {
    for (let left = next(); left > 0; left -= 1) {
      let end: Step = { at: 0, x: 0, y: 0 };
      const steps = Array.from({ length: next() }, () => (end = { at: end.at + next(), x: end.x + next(), y: end.y + next() }));
      movements.push({ number: movements.length, donor, steps, end, span: Math.hypot(end.x, end.y), angle: Math.atan2(end.y, end.x) });
    }
    for (let left = next(); left > 0; left -= 1) pauses.push({ donor, rest: next(), hold: next() });
  }
  return { donors, movements, pauses };
};

let kept: ReturnType<typeof read> | undefined;

const movementsOf = () => (kept ??= read());

const normal = (random: Random) => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());

const habitsOf = (habits: number, donors: readonly number[]) => {
  const random = randomOf(habits);
  const left = [...donors];
  const own = new Set(Array.from({ length: preferred }, () => left.splice(Math.floor(random() * left.length), 1)[0]));
  return { own, width: spread.clicks * Math.exp(spread.people * normal(random)) };
};

const turnBetween = (one: number, other: number) => Math.abs(Math.atan2(Math.sin(one - other), Math.cos(one - other)));

const sideWithin = (start: number, size: number, limit: number) => {
  const [low, high] = [Math.max(0, start), Math.min(limit, start + size)];
  const middle = clamped(Math.floor((low + high) / 2), 0, limit - 1);
  return { middle, half: high - low < smallest ? 0 : (high - low) / 2, holds: (value: number) => value >= low && value < high };
};

type Side = ReturnType<typeof sideWithin>;

const reachIn = (...sides: readonly Side[]) => Math.min(reach, ...sides.flatMap(({ half }) => (half === 0 ? [] : [1 - edge / half])));

const placeIn = (across: Side, down: Side, { x, y }: Place): Place => {
  const share = Math.min(1, reachIn(across, down) / Math.hypot(x, y));
  return { x: across.middle + Math.round(x * share * across.half), y: down.middle + Math.round(y * share * down.half) };
};

type Moved = { readonly movement: Movement; readonly isMirrored: boolean; readonly from: Place; readonly to: Place };

const missOf = ({ movement: { end }, isMirrored, from, to }: Moved): Place => ({ x: to.x - from.x - (isMirrored ? -end.x : end.x), y: to.y - from.y - end.y });

const isClose = (moved: Moved) => {
  const { x, y } = missOf(moved);
  return Math.max(Math.abs(x), Math.abs(y)) <= pixels * moved.movement.steps.length;
};

const shareOf = (miss: number, place: number, count: number) => Math.sign(miss) * Math.max(0, Math.ceil((Math.abs(miss) - place) / count));

const inWholePixels = (moved: Moved): readonly Step[] => {
  const { movement: { steps }, isMirrored, from } = moved;
  const miss = missOf(moved);
  const moves = steps.map(({ at, x, y }, index) => {
    const before = steps[index - 1] ?? { x: 0, y: 0 };
    return { at, x: isMirrored ? before.x - x : x - before.x, y: y - before.y };
  });
  const places = new Map(moves.toSorted((one, other) => Math.hypot(other.x, other.y) - Math.hypot(one.x, one.y)).map((move, place) => [move, place]));
  let { x, y } = from;
  return moves.map((move) => {
    const place = places.get(move) ?? 0;
    x += move.x + shareOf(miss.x, place, steps.length);
    y += move.y + shareOf(miss.y, place, steps.length);
    return { at: move.at, x, y };
  });
};

const turned = ({ movement: { steps, end }, isMirrored, from, to }: Moved): readonly Step[] => {
  const flip = isMirrored ? -1 : 1;
  const [dx, dy, ex] = [to.x - from.x, to.y - from.y, end.x * flip];
  const size = ex * ex + end.y * end.y;
  const [cos, sin] = [(dx * ex + dy * end.y) / size, (dy * ex - dx * end.y) / size];
  return steps.map(({ at, x, y }) => ({ at, x: Math.round(from.x + x * flip * cos - y * sin), y: Math.round(from.y + x * flip * sin + y * cos) }));
};

const movedTo = (moved: Moved) => {
  let last = moved.from;
  return (isClose(moved) ? inWholePixels(moved) : turned(moved)).filter((step) => {
    const isMove = step.x !== last.x || step.y !== last.y;
    last = step;
    return isMove;
  });
};

export const pathTo: PathTo = ({ from, target, view, within, habits, seed, used }) => {
  const { donors, movements, pauses } = movementsOf();
  const random = randomOf(habits, seed);
  const { own, width } = habitsOf(habits, donors);
  const [across, down] = [sideWithin(target.left, target.width, view.width), sideWithin(target.top, target.height, view.height)];
  const isInView = ({ x, y }: Place) => x >= 0 && y >= 0 && x < view.width && y < view.height;
  const start = from === undefined ? { x: Math.floor(random() * view.width), y: 0 } : { x: clamped(Math.round(from.x), 0, view.width - 1), y: clamped(Math.round(from.y), 0, view.height - 1) };

  const fitting = pauses.filter(({ donor, rest, hold }) => own.has(donor) && rest + hold <= within / 2);
  const { rest, hold } = fitting[Math.floor(random() * fitting.length)] ?? { rest: 0, hold: clamped(within, 0, plainHold) };
  const left = Math.max(0, within - rest - hold);
  const inOneStep = ({ x, y }: Place): Path => ({ steps: [{ at: Math.min(frame, left), x, y }], rest, hold });

  if (across.holds(start.x) && down.holds(start.y)) {
    const [turn, away] = [2 * Math.PI * random(), nearby * random() ** 2];
    const shareOn = ({ middle, half }: Side, value: number) => (half === 0 ? 0 : (value - middle) / half);
    return inOneStep(placeIn(across, down, { x: shareOn(across, start.x + away * Math.cos(turn)), y: shareOn(down, start.y + away * Math.sin(turn)) }));
  }

  const drawn = (): Place => {
    const share = { x: width * normal(random), y: width * normal(random) };
    return Math.hypot(share.x, share.y) > reachIn(across, down) ? drawn() : share;
  };
  const end = placeIn(across, down, drawn());
  const [span, angle] = [Math.hypot(end.x - start.x, end.y - start.y), Math.atan2(end.y - start.y, end.x - start.x)];
  if (span < shortest) return inOneStep(end);

  const uses = new Map(used.map((number, at) => [number, at]));
  const ranked = movements
    .filter((movement) => movement.end.at <= left)
    .map((movement) => {
      const [plain, mirrored] = [turnBetween(movement.angle, angle), turnBetween(Math.PI - movement.angle, angle)];
      const moved = { movement, isMirrored: mirrored < plain, from: start, to: end };
      return { moved, cost: Math.abs(Math.log(movement.span / span)) + Math.min(plain, mirrored) + (own.has(movement.donor) ? 0 : foreign) + (isClose(moved) ? 0 : stretched) };
    })
    .toSorted((one, other) => one.cost - other.cost);
  const pathOf = ({ moved }: (typeof ranked)[number]): readonly Path[] => {
    const [first, ...further] = movedTo(moved);
    return first !== undefined && isInView(first) && further.every(isInView) ? [{ steps: [first, ...further], rest, hold, movement: moved.movement.number }] : [];
  };
  const paths: Path[] = [];
  for (const fitting of ranked.filter(({ moved }) => !uses.has(moved.movement.number)).slice(0, looked)) {
    paths.push(...pathOf(fitting));
    if (paths.length === near) break;
  }
  const again = () => ranked.filter(({ moved }) => uses.has(moved.movement.number)).toSorted((one, other) => (uses.get(one.moved.movement.number) ?? 0) - (uses.get(other.moved.movement.number) ?? 0));
  const oldest = () => again().values().flatMap(pathOf).next().value;
  return paths[Math.floor(random() * paths.length)] ?? oldest() ?? inOneStep(end);
};
