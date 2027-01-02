import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

type Step = readonly [at: number, x: number, y: number];
type Donor = { readonly movements: Array<ReadonlyArray<Step>>; readonly pauses: Array<readonly [rest: number, hold: number]> };

const longestGap = 250;
const longest = 4_000;
const [leastSpan, leastSteps] = [8, 5];
const [longestRest, longestHold] = [2_500, 300];

const usage = "usage: bun scripts/pointer-movements.ts <target> <folder>:<people>:<most movements of one person>:<ms of one frame, 0 keeps every position>...";
const [target, ...sources] = process.argv.slice(2);
if (target === undefined || sources.length === 0) throw new Error(usage);

const spanOf = (steps: ReadonlyArray<Step>) => {
  const [first, last] = [steps[0], steps.at(-1)];
  return first === undefined || last === undefined ? 0 : Math.hypot(last[1] - first[1], last[2] - first[2]);
};

const inFrames = (steps: ReadonlyArray<Step>, frame: number): Step[] => {
  const shown = new Map<number, Step>();
  for (const [at, x, y] of steps) shown.set(Math.ceil((at - (steps[0]?.[0] ?? 0)) / frame), [at, x, y]);
  return [...shown].map(([number, [, x, y]]): Step => [Math.round(number * frame), x, y]).filter(([, x, y], index, all) => x !== all[index - 1]?.[1] || y !== all[index - 1]?.[2]);
};

const readInto = ({ movements, pauses }: Donor, text: string, frame: number) => {
  let steps: Step[] = [];
  let pressed: { readonly at: number; readonly rest: number } | undefined;
  const ended = () => {
    const shown = frame > 0 ? inFrames(steps, frame) : steps;
    const [first, last] = [shown[0], shown.at(-1)];
    const isMovement = first !== undefined && last !== undefined && shown.length >= 3 && spanOf(shown) >= leastSpan;
    if (isMovement && shown.length >= leastSteps && last[0] - first[0] <= longest) movements.push(shown);
    steps = [];
    return isMovement;
  };
  for (const line of text.split("\n").slice(1)) {
    const [time, left, top, event] = line.split(",", 4);
    const [at, x, y] = [Number(time), Math.round(Number(left)), Math.round(Number(top))];
    if (![at, x, y].every(Number.isFinite)) continue;
    const last = steps.at(-1);
    if (event === "mousemove") {
      if (last !== undefined && at - last[0] > longestGap) ended();
      else if (last !== undefined && (at <= last[0] || (x === last[1] && y === last[2]))) continue;
      steps.push([at, x, y]);
    } else if (event === "mousedown") pressed = ended() && last !== undefined ? { at, rest: at - last[0] } : undefined;
    else if (event === "mouseup" && pressed !== undefined) {
      const hold = at - pressed.at;
      if (pressed.rest <= longestRest && hold > 0 && hold <= longestHold) pauses.push([pressed.rest, hold]);
      pressed = undefined;
    } else if (event === "wheel" || event === "scroll") ended();
  }
  ended();
};

const chosen = <A>(items: readonly A[], count: number): readonly A[] => {
  let state = (7 * 2_654_435_761) >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const order = [...items.keys()];
  for (let at = order.length - 1; at > 0; at -= 1) {
    const other = Math.floor(random() * (at + 1));
    [order[at], order[other]] = [order[other] ?? 0, order[at] ?? 0];
  }
  return order.slice(0, count).flatMap((at) => {
    const item = items[at];
    return item === undefined ? [] : [item];
  });
};

const atMost = <A>(items: readonly A[], most: number) => (items.length > most ? chosen(items, most) : items);

const donorsIn = (source: string) => {
  const [, folder, count, most, frame] = /^(.+):(\d+):(\d+):([\d.]+)$/u.exec(source) ?? [];
  if (folder === undefined) throw new Error(usage);
  const people = new Map<string, Donor>();
  for (const name of readdirSync(folder).sort()) {
    const who = /^(p\d+)-b\d+-t\d+\.csv$/u.exec(name)?.[1];
    if (who === undefined) continue;
    const donor = people.get(who) ?? { movements: [], pauses: [] };
    people.set(who, donor);
    readInto(donor, readFileSync(path.join(folder, name), "utf8"), Number(frame));
  }
  return chosen([...people.keys()].sort(), Number(count)).flatMap((who) => {
    const donor = people.get(who);
    return donor === undefined ? [] : [{ movements: atMost(donor.movements, Number(most)), pauses: atMost(donor.pauses, Number(most)) }];
  });
};

const bytes: number[] = [];
const put = (value: number) => {
  let left = value < 0 ? -2 * value - 1 : 2 * value;
  for (; left > 127; left = Math.floor(left / 128)) bytes.push((left & 127) | 128);
  bytes.push(left);
};
const donors = sources.flatMap(donorsIn);
put(donors.length);
for (const { movements, pauses } of donors) {
  put(movements.length);
  for (const steps of movements.toSorted((one, other) => spanOf(one) - spanOf(other))) {
    put(steps.length - 1);
    for (const [index, step] of steps.slice(1).entries()) for (const axis of [0, 1, 2] as const) put(step[axis] - (steps[index]?.[axis] ?? 0));
  }
  put(pauses.length);
  for (const pause of pauses.toSorted(([one], [other]) => one - other)) pause.forEach(put);
}
const packed = deflateRawSync(Uint8Array.from(bytes), { level: 9 });
mkdirSync(path.dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify({ collection: createHash("sha256").update(packed).digest("hex").slice(0, 12), packed: packed.toString("base64") })}\n`);
console.log(`${donors.length} people, ${donors.reduce((sum, { movements }) => sum + movements.length, 0)} movements, ${donors.reduce((sum, { pauses }) => sum + pauses.length, 0)} pauses, ${packed.length} bytes packed`);
