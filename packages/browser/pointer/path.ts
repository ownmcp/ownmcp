import { inflateRawSync } from "node:zlib";
import recorded from "./movements.json" with { type: "json" };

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

const looked = 200;

const nearby = 24;

const shortest = 8;

const frame = 16;

const plainHold = 60;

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

const collection = () => (kept ??= read());

const habitsOf = (habits: number, donors: readonly number[]) => {
  const random = randomOf(habits);
  const left = [...donors];
  return new Set(Array.from({ length: preferred }, () => left.splice(Math.floor(random() * left.length), 1)[0]));
};

const turnBetween = (one: number, other: number) => Math.abs(Math.atan2(Math.sin(one - other), Math.cos(one - other)));

const spanWithin = (start: number, size: number, limit: number) => {
  const [low, high] = [Math.max(0, Math.ceil(start)), Math.min(limit, Math.ceil(start + size)) - 1];
  const middle = clamped(Math.floor(start + size / 2), 0, limit - 1);
  return low <= high ? { low, high, middle } : { low: middle, high: middle, middle };
};

const normal = (random: Random) => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());

const movedTo = ({ steps, end }: Movement, isMirrored: boolean, from: Place, to: Place) => {
  const flip = isMirrored ? -1 : 1;
  const [dx, dy, ex] = [to.x - from.x, to.y - from.y, end.x * flip];
  const size = ex * ex + end.y * end.y;
  const [cos, sin] = [(dx * ex + dy * end.y) / size, (dy * ex - dx * end.y) / size];
  let last = from;
  return steps.flatMap(({ at, x, y }) => {
    const step = { at, x: Math.round(from.x + x * flip * cos - y * sin), y: Math.round(from.y + x * flip * sin + y * cos) };
    if (step.x === last.x && step.y === last.y) return [];
    last = step;
    return [step];
  });
};

export const pathTo: PathTo = ({ from, target, view, within, habits, seed, used }) => {
  const { donors, movements, pauses } = collection();
  const random = randomOf(habits, seed);
  const own = habitsOf(habits, donors);
  const [across, down] = [spanWithin(target.left, target.width, view.width), spanWithin(target.top, target.height, view.height)];
  const isInView = ({ x, y }: Place) => x >= 0 && y >= 0 && x < view.width && y < view.height;
  const start = from === undefined ? { x: Math.floor(random() * view.width), y: 0 } : { x: clamped(Math.round(from.x), 0, view.width - 1), y: clamped(Math.round(from.y), 0, view.height - 1) };

  const fitting = pauses.filter(({ donor, rest, hold }) => own.has(donor) && rest + hold <= within / 2);
  const { rest, hold } = fitting[Math.floor(random() * fitting.length)] ?? { rest: 0, hold: clamped(within, 0, plainHold) };
  const left = Math.max(0, within - rest - hold);
  const inOneStep = ({ x, y }: Place): Path => ({ steps: [{ at: Math.min(frame, left), x, y }], rest, hold });

  if (start.x >= across.low && start.x <= across.high && start.y >= down.low && start.y <= down.high) {
    const [turn, away] = [2 * Math.PI * random(), nearby * random() ** 2];
    return inOneStep({ x: clamped(Math.round(start.x + away * Math.cos(turn)), across.low, across.high), y: clamped(Math.round(start.y + away * Math.sin(turn)), down.low, down.high) });
  }

  const placed = ({ low, high, middle }: typeof across) => clamped(Math.round(middle + (normal(random) * (high - low)) / 6), low, high);
  const end = { x: placed(across), y: placed(down) };
  const [span, angle] = [Math.hypot(end.x - start.x, end.y - start.y), Math.atan2(end.y - start.y, end.x - start.x)];
  if (span < shortest) return inOneStep(end);

  const uses = new Map(used.map((number, at) => [number, at]));
  const ranked = movements
    .filter((movement) => movement.end.at <= left)
    .map((movement) => {
      const [plain, mirrored] = [turnBetween(movement.angle, angle), turnBetween(Math.PI - movement.angle, angle)];
      return { movement, isMirrored: mirrored < plain, cost: Math.abs(Math.log(movement.span / span)) + Math.min(plain, mirrored) + (own.has(movement.donor) ? 0 : foreign) };
    })
    .toSorted((one, other) => one.cost - other.cost);
  const pathOf = ({ movement, isMirrored }: (typeof ranked)[number]): readonly Path[] => {
    const [first, ...further] = movedTo(movement, isMirrored, start, end);
    return first !== undefined && isInView(first) && further.every(isInView) ? [{ steps: [first, ...further], rest, hold, movement: movement.number }] : [];
  };
  const paths: Path[] = [];
  for (const fitting of ranked.filter(({ movement }) => !uses.has(movement.number)).slice(0, looked)) {
    paths.push(...pathOf(fitting));
    if (paths.length === near) break;
  }
  const again = () => ranked.filter(({ movement }) => uses.has(movement.number)).toSorted((one, other) => (uses.get(one.movement.number) ?? 0) - (uses.get(other.movement.number) ?? 0));
  const oldest = () => again().values().flatMap(pathOf).next().value;
  return paths[Math.floor(random() * paths.length)] ?? oldest() ?? inOneStep(end);
};
