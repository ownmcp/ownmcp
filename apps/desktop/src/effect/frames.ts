import references from "../../e2e/frames.json" with { type: "json" };

type Reference = {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  readonly right?: number;
  readonly stretch?: string;
  readonly pin?: string;
};

type State = {
  readonly mode: string;
  readonly route?: string;
  readonly phase?: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly parts: Readonly<Record<string, Reference>>;
};

export const states: Readonly<Record<string, State>> = references.states;

const selectors: Readonly<Record<string, string>> = {
  sidebar: "#sidebar",
  titlebar: '[data-slot="sidebar-titlebar"]',
  place: '[data-slot="place"]',
  assistants: '#sidebar a[href="/assistants"]',
  activity: '#sidebar a[href="/activity"]',
  apps: '#sidebar [data-slot="sidebar-group-label"]',
  inbox: '#sidebar a[href="/inbox"]',
  settings: '#sidebar a[href="/settings"]',
  panel: '[data-slot="sidebar-panel"]',
  header: '[data-slot="sidebar-panel"] header',
  slot: '[data-slot="sidebar-window-controls"]',
  trigger: '[data-sidebar="trigger"]',
  divider: '[data-slot="sidebar-panel"] header [data-slot="separator"]',
  title: '[data-slot="sidebar-panel"] header h1',
  backdrop: '[data-slot="sidebar-backdrop"]',
  "settings heading": "section h2",
  "settings list": "section > div",
  "login row": "section > div > div:nth-child(1)",
  "login label": 'label[for="autostart"]',
  "login description": "section > div > div:nth-child(1) p",
  "login switch": "#autostart",
  "version row": "section > div > div:nth-child(2)",
  "version label": "section > div > div:nth-child(2) p",
  "version sentence": "section > div > div:nth-child(2) p:nth-of-type(2)",
  restart: '[data-test="restart-engine"]',
};

const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

const until = async (done: () => boolean, within = 5_000) => {
  const deadline = performance.now() + within;
  while (!done() && performance.now() < deadline) await frame();
  return done();
};

const still = async () => {
  await frame();
  await frame();
  await until(() => document.getAnimations().length === 0);
};

const trigger = () => document.querySelector<HTMLElement>(selectors["trigger"] ?? "");

const expanded = () => trigger()?.getAttribute("aria-expanded") === "true";

const edge = () => document.querySelector<HTMLElement>('[data-slot="sidebar-edge"]');

const edgeWidth = () => Number(edge()?.getAttribute("aria-valuenow"));

const press = async (key: string) => {
  const before = edgeWidth();
  edge()?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  await until(() => edgeWidth() !== before, 1_000);
};

const resize = async (width: number) => {
  if (edge() === null || edgeWidth() === width) return;
  await press(width >= Number(edge()?.getAttribute("aria-valuemax")) ? "End" : "Home");
  for (let step = 0; edgeWidth() < width && step < 64; step += 1) await press("ArrowRight");
};

export const arrange = async (name: string) => {
  const state = states[name];
  if (state === undefined) return;
  if (expanded() !== (state.mode !== "closed")) trigger()?.click();
  await until(() => expanded() === (state.mode !== "closed"));
  await still();
  const width = state.parts["sidebar"]?.width;
  if (state.mode === "docked" && width !== undefined) await resize(width);
  await still();
};

const round = (value: number) => Math.round(value * 10) / 10;

export const compare = (name: string): ReadonlyArray<string> => {
  const state = states[name];
  if (state === undefined) return [`no reference state "${name}"`];
  const wider = innerWidth - state.viewport.width;
  const taller = innerHeight - state.viewport.height;
  return Object.entries(state.parts).flatMap(([part, reference]) => {
    const element = document.querySelector(selectors[part] ?? "");
    if (element === null || element.getClientRects().length === 0) return [`${part}: not rendered`];
    const found = element.getBoundingClientRect();
    const wanted = {
      x: reference.x,
      y: reference.y === undefined ? undefined : reference.y + (reference.pin === "bottom" ? taller : 0),
      width: reference.width === undefined ? undefined : reference.width + (reference.stretch?.includes("x") ? wider : 0),
      height: reference.height === undefined ? undefined : reference.height + (reference.stretch?.includes("y") ? taller : 0),
      right: reference.right,
    };
    const edges = { x: found.x, y: found.y, width: found.width, height: found.height, right: found.right };
    return (["x", "y", "width", "height", "right"] as const).flatMap((side) => {
      const value = wanted[side];
      return value === undefined || Math.abs(edges[side] - value) <= 1 ? [] : [`${part} ${side} ${round(edges[side])} for ${value}`];
    });
  });
};

const extent = (element: Element) => {
  const { x, y, width } = element.getBoundingClientRect();
  return { x, y, width };
};

export const closing = async (docked: string) => {
  await arrange(docked);
  const panel = document.querySelector(selectors["panel"] ?? "");
  if (panel === null) return { error: "no panel" };
  const open = extent(panel);
  trigger()?.click();
  const frames: Array<ReturnType<typeof extent>> = [];
  const started = performance.now();
  do {
    await frame();
    frames.push(extent(panel));
  } while (performance.now() - started < 2_000 && (frames.length < 2 || document.getAnimations().length > 0));
  const closed = extent(panel);
  const strictly = (value: number, a: number, b: number) => value > Math.min(a, b) && value < Math.max(a, b);
  const between = frames.filter((at) => strictly(at.x, open.x, closed.x) && strictly(at.y, open.y, closed.y) && strictly(at.width, open.width, closed.width)).length;
  trigger()?.click();
  await until(expanded);
  await still();
  return { reduced: matchMedia("(prefers-reduced-motion: reduce)").matches, open, closed, frames: frames.length, between };
};
