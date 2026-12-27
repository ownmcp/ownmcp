import { parseArgs } from "node:util";
import type { ActionSeen, Evidence, Listener } from "../packages/browser/authoring/recorder.ts";
import type { Event } from "../packages/browser/supervisor.ts";
import { type Exchange, navigated, recorded, type Setup, site, tab } from "../packages/browser/test/feed.ts";

const { values } = parseArgs({ options: { seed: { type: "string", default: "1" }, trials: { type: "string", default: "40" } } });

const credentials = ["fixture-known-value-a", "fixture-known-value-b"] as const;

const random = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
};

type Chance = ReturnType<typeof random>;

interface Step {
  readonly events: ReadonlyArray<Exchange | Event>;
  readonly caused?: boolean;
  readonly start?: boolean;
  readonly outside?: boolean;
}

interface Trial {
  readonly setup: Setup;
  readonly steps: ReadonlyArray<Step>;
}

const listener: Listener = { type: "click", script: "7", line: 5, column: 2 };

const handler = { callFrames: [{ scriptId: "7", lineNumber: 5, columnNumber: 9 }] };

const later = { callFrames: [{ scriptId: "7", lineNumber: 15, columnNumber: 4 }], parent: handler };

const poll = { callFrames: [{ scriptId: "8", lineNumber: 3, columnNumber: 1 }] };

const html = { "content-type": "text/html" };

const trialOf = (chance: Chance) => {
  let made = 0;
  const pick = (limit: number) => Math.floor(chance() * limit);
  const one = (step: Omit<Step, "events">, fields: Partial<Exchange>): Step => ({ ...step, events: [{ id: `r${++made}`, url: `${site}/status/${pick(3)}?access=${credentials[pick(2)]}`, at: 1000 + pick(3000), body: "{}", ...fields }] });
  const address = `${site}/next/${pick(900)}?view=${credentials[0]}&tag=a&tag=b`;
  const opened: Partial<Exchange> = { url: address, type: "Document", loader: "l2", answered: html, body: "<p>next</p>", at: 1100 };
  const background = () => Array.from({ length: pick(4) }, () => one({}, { stack: poll }));
  const commit: Step = { events: [navigated("l2")] };
  const followers = () => Array.from({ length: 1 + pick(3) }, () => one({ caused: true }, { loader: "l2", type: "Script", answered: { "content-type": "text/javascript" }, body: "" }));
  const action: Partial<ActionSeen> = { startedAt: 1000, listeners: [listener] };
  const navigation = { loader: "l2", address: `${address}#part` };
  const click = (steps: ReadonlyArray<Step>): Trial => ({ setup: { action }, steps });
  const navigate = (steps: ReadonlyArray<Step>, given: Partial<ActionSeen> = { navigation }): Trial => ({ setup: { navigates: true, action: { startedAt: 1000, ...given } }, steps });
  return { one, pick, opened, address, background, commit, followers, click, navigate };
};

type Parts = ReturnType<typeof trialOf>;

const variants: { readonly [name: string]: (parts: Parts) => Trial } = {
  control: ({ one, opened, background, commit, followers, navigate }) => navigate([...background(), one({ caused: true, start: true }, opened), commit, ...followers()]),
  redirected: ({ one, opened, background, commit, followers, navigate }) => {
    const first = one({ caused: true, start: true }, { ...opened, until: "sent" });
    const [start] = first.events;
    const id = start !== undefined && "id" in start ? start.id : "";
    return navigate([...background(), first, { caused: true, events: [{ ...opened, id, url: `${site}/landed`, redirects: { status: 302, headers: {} } }] }, commit, ...followers()]);
  },
  duplicate: ({ one, opened, commit, navigate }) => navigate([one({ caused: true }, opened), one({}, opened), commit]),
  competing: ({ one, opened, background, navigate }) => navigate([...background(), one({}, { ...opened, loader: "l3", url: `${site}/other` }), { events: [navigated("l3")] }, one({ caused: true, outside: false }, { ...opened, method: "POST", sent: "omitted" })]),
  otherAddress: ({ one, opened, address, commit, navigate }) => navigate([one({}, { ...opened, url: address.replace(credentials[0], credentials[1]) }), commit]),
  reordered: ({ one, opened, address, commit, navigate }) => navigate([one({}, { ...opened, url: address.replace("tag=a&tag=b", "tag=b&tag=a") }), commit]),
  failed: ({ one, opened, background, navigate }) => navigate([...background(), one({ caused: true }, { ...opened, until: "failed" })]),
  download: ({ one, opened, navigate }) => navigate([one({ caused: true }, { ...opened, answered: { "content-type": "application/octet-stream" }, until: "failed" })], {}),
  sameDocument: ({ background, navigate }) => navigate(background(), {}),
  missing: ({ background, commit, followers, navigate }) => navigate([...background(), commit, ...followers()]),
  early: ({ one, opened, commit, navigate }) => navigate([one({}, { ...opened, at: 900 }), commit]),
  successor: ({ one, opened, commit, followers, navigate }) => navigate([one({ caused: true, start: true }, opened), commit, ...followers(), { events: [navigated("l4")] }, one({ outside: true }, { ...opened, loader: "l4" })]),
  handler: ({ one, background, click }) => click([...background(), one({ caused: true }, { stack: handler }), one({ caused: true }, { stack: later, at: 3500 })]),
  equalStacks: ({ one, click }) => click([one({ caused: true }, { stack: later }), one({}, { stack: later })]),
  batch: ({ one, click }) => click([one({ caused: true }, { method: "POST", headers: { "content-type": "application/json" }, sent: JSON.stringify([{ op: "Set", token: credentials[0] }, { op: "Set", token: credentials[1] }]), stack: handler })]),
  opaque: ({ one, click }) => click([one({ caused: true }, { method: "POST", sent: "omitted", stack: handler })]),
  worker: ({ one, click }) => click([{ events: [{ method: "Target.attachedToTarget", params: { sessionId: "w", targetInfo: { type: "worker" } }, sessionId: tab.session }] }, one({ caused: true }, { session: "w", frame: undefined, loader: "" })]),
  frame: ({ one, click }) => click([one({ outside: true }, { frame: "child", loader: "l9", type: "Document" })]),
  socket: ({ pick, click }) => click([{ events: Array.from({ length: 1 + pick(5) }, (_, index) => ({ method: index % 2 === 0 ? "Network.webSocketFrameSent" : "Network.webSocketFrameReceived", params: { requestId: "ws" }, sessionId: tab.session })) }]),
};

interface Tally {
  trials: number;
  exact: number;
  promoted: number;
  promotedWrongly: number;
  controls: number;
  controlsMissed: number;
  caused: number;
  causedNotPromoted: number;
  excluded: number;
  sent: number;
  received: number;
  candidates: Partial<Record<Evidence, number>>;
}

const empty = (): Tally => ({ trials: 0, exact: 0, promoted: 0, promotedWrongly: 0, controls: 0, controlsMissed: 0, caused: 0, causedNotPromoted: 0, excluded: 0, sent: 0, received: 0, candidates: {} });

const isHop = (item: Exchange | Event): item is Exchange => "id" in item;

const scored = async (tally: Tally, { setup, steps }: Trial, holds: ReadonlyArray<string>, automatic: boolean) => {
  const hops = steps.filter(({ outside, events }) => outside !== true && events.some(isHop));
  const caused = hops.flatMap((step, index) => (step.caused === true ? [index + 1] : []));
  const start = hops.findIndex((step) => step.start === true) + 1;
  const { receipt } = await recorded({ ...setup, holds, automatic }, steps.flatMap(({ events }) => events));
  if (receipt.candidates.length !== receipt.hops) throw new Error("a request is no candidate");
  tally.trials += 1;
  tally.controls += start === 0 ? 0 : 1;
  tally.controlsMissed += start !== 0 && receipt.proposed !== start ? 1 : 0;
  tally.promoted += receipt.proposed === undefined ? 0 : 1;
  tally.promotedWrongly += receipt.proposed !== undefined && receipt.proposed !== start ? 1 : 0;
  tally.exact += (receipt.proposed ?? 0) === start ? 1 : 0;
  tally.caused += caused.length;
  tally.causedNotPromoted += caused.filter((reference) => reference !== receipt.proposed).length;
  tally.excluded += receipt.excluded;
  tally.sent += receipt.sockets.sent;
  tally.received += receipt.sockets.received;
  for (const { evidence } of receipt.candidates) tally.candidates[evidence] = (tally.candidates[evidence] ?? 0) + 1;
};

const cells = { off: { holds: credentials, automatic: false }, before: { holds: [], automatic: true }, after: { holds: credentials, automatic: true } } as const;

const run = async ({ holds, automatic }: { readonly holds: ReadonlyArray<string>; readonly automatic: boolean }) => {
  const chance = random(Number(values.seed));
  const total = empty();
  for (const variant of Object.values(variants)) for (let trial = 0; trial < Number(values.trials); trial += 1) await scored(total, variant(trialOf(chance)), holds, automatic);
  return total;
};

const [off, before, after] = await Promise.all([run(cells.off), run(cells.before), run(cells.after)]);
process.stdout.write(`${JSON.stringify({ seed: Number(values.seed), variants: Object.keys(variants), off, before, after }, null, 2)}\n`);
const qualified = off.promoted === 0 && [before, after].every(({ promotedWrongly, controlsMissed, controls }) => promotedWrongly === 0 && controlsMissed === 0 && controls > 0) && JSON.stringify(before) === JSON.stringify(after);
process.exitCode = qualified ? 0 : 1;
