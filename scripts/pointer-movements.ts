import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

type Step = readonly [at: number, x: number, y: number];
type Donor = { readonly movements: Array<ReadonlyArray<Step>>; readonly pauses: Array<readonly [rest: number, hold: number]> };

const donorCount = 17;
const longestGap = 250;
const longest = 4_000;
const [leastSpan, leastSteps] = [8, 5];
const [longestRest, leastHold, longestHold] = [600, 40, 150];

const [folder] = process.argv.slice(2);
if (folder === undefined) throw new Error("usage: bun scripts/pointer-movements.ts <folder with the csv files of mouse-movement-data.zip>");

const spanOf = (steps: ReadonlyArray<Step>) => {
  const [first, last] = [steps[0], steps.at(-1)];
  return first === undefined || last === undefined ? 0 : Math.hypot(last[1] - first[1], last[2] - first[2]);
};

const readInto = ({ movements, pauses }: Donor, text: string) => {
  let steps: Step[] = [];
  let pressed: { readonly at: number; readonly rest: number } | undefined;
  const ended = () => {
    const [first, last] = [steps[0], steps.at(-1)];
    const isMovement = first !== undefined && last !== undefined && steps.length >= 3 && spanOf(steps) >= leastSpan;
    if (isMovement && steps.length >= leastSteps && last[0] - first[0] <= longest) movements.push(steps);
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
      if (pressed.rest <= longestRest && hold >= leastHold && hold <= longestHold) pauses.push([pressed.rest, hold]);
      pressed = undefined;
    } else if (event === "wheel" || event === "scroll") ended();
  }
  ended();
};

const people = new Map<string, Donor>();
for (const name of readdirSync(folder).sort()) {
  const who = /^(p\d+)-b\d+-t\d+\.csv$/u.exec(name)?.[1];
  if (who === undefined) continue;
  const donor = people.get(who) ?? { movements: [], pauses: [] };
  people.set(who, donor);
  readInto(donor, readFileSync(path.join(folder, name), "utf8"));
}

let state = (7 * 2_654_435_761) >>> 0;
const random = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
};
const order = [...people.keys()].sort();
for (let at = order.length - 1; at > 0; at -= 1) {
  const other = Math.floor(random() * (at + 1));
  [order[at], order[other]] = [order[other] ?? "", order[at] ?? ""];
}

const bytes: number[] = [];
const put = (value: number) => {
  let left = value < 0 ? -2 * value - 1 : 2 * value;
  for (; left > 127; left = Math.floor(left / 128)) bytes.push((left & 127) | 128);
  bytes.push(left);
};
const donors = order.slice(0, donorCount).flatMap((who) => people.get(who) ?? []);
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
const target = path.join(import.meta.dir, "../packages/browser/pointer/movements.json");
mkdirSync(path.dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify({ packed: deflateRawSync(Uint8Array.from(bytes), { level: 9 }).toString("base64") })}\n`);
console.log(`${donors.length} donors, ${donors.reduce((sum, { movements }) => sum + movements.length, 0)} movements, ${donors.reduce((sum, { pauses }) => sum + pauses.length, 0)} pauses, ${bytes.length} bytes`);
