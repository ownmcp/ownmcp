import { Effect } from "effect";
import { engine, shown } from "$lib/shell.ts";
import { feed } from "./inbox/feed.ts";
import { items } from "#fixtures";
import { setSignedOut } from "./attention.ts";
import { loadSaved } from "./saved.ts";

type Report = Readonly<Record<string, unknown>>;

const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

const until = async <A>(read: () => A | undefined | false | null, within = 10_000): Promise<A | undefined> => {
  const deadline = performance.now() + within;
  while (performance.now() < deadline) {
    const value = read();
    if (value !== undefined && value !== false && value !== null) return value;
    await frame();
  }
  return undefined;
};

const task = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const answers = () =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(engine, (client) => client["status show"]({}))).pipe(Effect.map(() => true), Effect.orElseSucceed(() => false)));

const settle = async () => {
  await frame();
  await frame();
};

const visible = (element: Element | null) => element !== null && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";

const describe = (element: Element | null) =>
  element === null ? null : { tag: element.localName, role: element.getAttribute("role"), id: element.id || element.getAttribute("data-id"), text: (element.textContent ?? "").trim().slice(0, 80) };

const live = () => [...document.querySelectorAll('[aria-live="polite"]')].map((region) => region.textContent ?? "").join("|");

const location = () => document.querySelector<HTMLElement>("[data-location]")?.dataset["location"] ?? "";

const sidebarState = () => document.querySelector('[data-slot="sidebar"]')?.getAttribute("data-state") ?? null;

const setSidebar = async (wanted: "expanded" | "collapsed") => {
  if ((await until(() => sidebarState())) !== wanted) document.querySelector<HTMLElement>('[data-sidebar="trigger"]')?.click();
  await until(() => sidebarState() === wanted);
};

const visit = async (path: string) => {
  const link = document.createElement("a");
  link.href = path;
  document.body.append(link);
  link.click();
  link.remove();
  await until(() => location() === path);
  await settle();
};

const press = (key: string) => {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
};

const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];

const subjects = new Set(items.map((item) => item.subject));

const shownSubjects = () => [...document.querySelectorAll('[role="option"], [data-test="message"]')].filter((element) => [...subjects].some((subject) => element.textContent?.includes(subject)));

const checks: Record<string, () => Promise<Report>> = {
  state: async () => ({ location: location(), title: document.title, active: describe(document.activeElement), live: live(), sidebar: sidebarState(), rows: options().length }),

  announce: async () => {
    await visit("/settings");
    const heading = await until(() => document.activeElement?.localName === "h1" && live() !== "" && document.activeElement);
    return { location: location(), active: describe(heading ?? document.activeElement), live: live(), focusVisible: heading === undefined ? null : heading.matches(":focus") };
  },

  keys: async () => {
    await visit("/inbox");
    const first = await until(() => options()[0]);
    first?.focus();
    const steps: Array<{ key: string; focused: string | null; rendered: boolean }> = [];
    for (const key of ["ArrowDown", "ArrowDown", "ArrowDown", "End", "Home", "PageDown"]) {
      const before = document.activeElement?.getAttribute("data-id") ?? null;
      press(key);
      const focused = await until(() => {
        const id = document.activeElement?.getAttribute("data-id") ?? null;
        return id !== before && id;
      }, 3_000);
      steps.push({ key, focused: focused ?? null, rendered: visible(document.activeElement) });
    }
    press("Enter");
    const opened = await until(() => location().startsWith("/inbox/") && location(), 3_000);
    await settle();
    const selected = document.querySelector('[role="option"][aria-selected="true"]')?.getAttribute("data-id") ?? null;
    return { steps, opened: opened ?? null, selected, setSize: first?.getAttribute("aria-setsize") ?? null, rows: options().length };
  },

  gap: async () => {
    await visit("/inbox");
    const inbox = await until(() => document.querySelector<HTMLElement>('[data-test="inbox"]'));
    const reloads = Number(inbox?.dataset["reloads"] ?? "0");
    const skipped = feed.item("m0002");
    const next = feed.item("m0001");
    if (skipped === undefined || next === undefined) return { error: "missing fixture rows" };
    feed.upsert({ ...skipped, sender: "Gap Skipped" }, false);
    const revision = feed.upsert({ ...next, sender: "Gap Delivered" });
    const after = await until(() => {
      const element = document.querySelector<HTMLElement>('[data-test="inbox"]');
      return element !== null && Number(element.dataset["revision"]) === revision && element;
    }, 3_000);
    await settle();
    const text = options()
      .slice(0, 3)
      .map((row) => row.textContent ?? "");
    return {
      revision,
      clientRevision: Number(after?.dataset["revision"] ?? "-1"),
      reloads: Number(after?.dataset["reloads"] ?? "-1") - reloads,
      skippedShown: text.some((line) => line.includes("Gap Skipped")),
      deliveredShown: text.some((line) => line.includes("Gap Delivered")),
    };
  },

  uncertain: async () => {
    await visit("/inbox/m0004");
    const before = feed.item("m0004")?.unread ?? null;
    await until(() => document.querySelector('[data-test="toggle-read"]'));
    feed.answer = "lost";
    document.querySelector<HTMLElement>('[data-test="toggle-read"]')?.click();
    const marker = await until(() => document.querySelector<HTMLElement>('[data-test="intent"][data-state="unconfirmed"]'), 3_000);
    const kept = { badge: marker?.textContent ?? null, server: feed.item("m0004")?.unread ?? null };
    const item = feed.item("m0005");
    if (item !== undefined) {
      feed.upsert(item, false);
      feed.upsert({ ...item, subject: `${item.subject}.` });
    }
    await settle();
    await settle();
    const afterReload = document.querySelector('[data-test="intent"][data-state="unconfirmed"]') !== null;
    feed.answer = "stored";
    document.querySelector<HTMLElement>('[data-test="toggle-read"]')?.click();
    const cleared = await until(() => document.querySelector('[data-test="intent"]') === null, 3_000);
    return { before, kept, afterReload, retried: cleared === true, server: feed.item("m0004")?.unread ?? null, writes: feed.writes };
  },

  apps: async () => {
    await visit("/apps");
    const launcher = await until(() => document.querySelector<HTMLElement>('[data-test="launcher"] a[data-app="board"]'));
    launcher?.click();
    const board = await until(() => document.querySelector('[data-test="app-surface"][data-app="board"]'));
    await settle();
    const fromLauncher = { location: location(), heading: document.querySelector("h1")?.textContent ?? null, surface: visible(board ?? null), sidebar: sidebarState() };
    document.querySelector<HTMLElement>('[data-sidebar="trigger"]')?.click();
    await until(() => sidebarState() === "expanded");
    await until(() => document.getAnimations().length === 0, 2_000);
    const sidebarEntry = document.querySelector<HTMLElement>('nav[aria-label="Apps"] a[data-app="follow-ups"]');
    const reachable = sidebarEntry !== null && visible(sidebarEntry) && sidebarEntry.getBoundingClientRect().left >= 0;
    sidebarEntry?.click();
    const followUps = await until(() => document.querySelector('[data-test="app-surface"][data-app="follow-ups"]'));
    await settle();
    const fromSidebar = { location: location(), heading: document.querySelector("h1")?.textContent ?? null, surface: visible(followUps ?? null), sidebar: sidebarState() };
    return { fromLauncher, reachable, fromSidebar };
  },

  fullscreen: async () => {
    await visit("/app/follow-ups");
    await until(() => sidebarState() === "expanded");
    const header = document.querySelector("header");
    const controls = [...(header?.querySelectorAll("button, a[href], [role=button]") ?? [])].filter(visible).map((element) => element.getAttribute("data-sidebar") ?? element.localName);
    const surface = document.querySelector('[data-test="app-surface"]');
    const named = [...document.querySelectorAll("button, a, [role=button]")].filter((element) => /full ?screen|maximi[sz]e|expand/i.test(`${element.textContent ?? ""} ${element.getAttribute("aria-label") ?? ""}`)).length;
    const widthBefore = surface?.getBoundingClientRect().width ?? 0;
    document.querySelector<HTMLElement>('[data-sidebar="trigger"]')?.click();
    await until(() => sidebarState() === "collapsed");
    await until(() => document.getAnimations().length === 0, 2_000);
    await settle();
    const widthAfter = surface?.getBoundingClientRect().width ?? 0;
    const inset = document.querySelector('[data-slot="sidebar-inset"]')?.getBoundingClientRect();
    const sidebarShown = visible(document.querySelector('[data-slot="sidebar-container"]'));
    document.querySelector<HTMLElement>('[data-sidebar="trigger"]')?.click();
    await until(() => sidebarState() === "expanded");
    await until(() => document.getAnimations().length === 0, 2_000);
    return { controls, named, widthBefore, widthAfter, sidebarShown, insetLeft: inset?.left ?? null, insetWidth: inset?.width ?? null, viewport: innerWidth };
  },

  closing: async () => {
    await visit("/inbox");
    await setSidebar("expanded");
    await until(() => document.getAnimations().length === 0, 2_000);
    const panel = document.querySelector('[data-slot="sidebar-panel"]');
    if (panel === null) return { error: "no panel" };
    const extent = () => {
      const { x, y, width } = panel.getBoundingClientRect();
      return { x, y, width };
    };
    const sidebar = document.querySelector('[data-slot="sidebar-container"]')?.getBoundingClientRect().width ?? null;
    const open = extent();
    document.querySelector<HTMLElement>('[data-sidebar="trigger"]')?.click();
    const frames: Array<ReturnType<typeof extent>> = [];
    const started = performance.now();
    do {
      await frame();
      frames.push(extent());
    } while (performance.now() - started < 2_000 && (frames.length < 2 || document.getAnimations().length > 0));
    const closed = extent();
    const strictly = (value: number, a: number, b: number) => value > Math.min(a, b) && value < Math.max(a, b);
    const between = frames.filter((at) => strictly(at.x, open.x, closed.x) && strictly(at.width, open.width, closed.width)).length;
    await setSidebar("expanded");
    await until(() => document.getAnimations().length === 0, 2_000);
    return { reduced: matchMedia("(prefers-reduced-motion: reduce)").matches, sidebar, open, closed, frames: frames.length, between };
  },

  "prepare-reopen": async () => {
    await visit("/app/follow-ups");
    await setSidebar("collapsed");
    await visit("/inbox/m0003");
    await setSidebar("expanded");
    await until(() => document.querySelector('[data-test="toggle-read"]'));
    feed.answer = "lost";
    document.querySelector<HTMLElement>('[data-test="toggle-read"]')?.click();
    await until(() => document.querySelector('[data-test="intent"][data-state="unconfirmed"]'), 3_000);
    feed.answer = "stored";
    await settle();
    return { location: location(), sidebar: sidebarState(), intent: document.querySelector('[data-test="intent"]')?.textContent ?? null };
  },

  reopened: async () => {
    const at = await until(() => location() !== "" && location());
    const sidebar = (await until(() => sidebarState())) ?? null;
    const intent = (await until(() => document.querySelector('[data-test="intent"]')))?.textContent ?? null;
    await visit("/app/follow-ups");
    await until(() => sidebarState() !== null);
    await settle();
    const app = sidebarState();
    return { location: at ?? null, sidebar, intent, app };
  },

  settings: async () => {
    await visit("/settings");
    await until(() => document.querySelector('[data-test="restart-engine"], section p.font-medium'));
    await document.fonts.ready;
    await settle();
    return { location: location(), rows: [...document.querySelectorAll("section p")].map((line) => line.textContent) };
  },

  recover: async () => {
    await visit("/settings");
    const button = await until(() => {
      const found = document.querySelector<HTMLButtonElement>('[data-test="restart-engine"]');
      return found !== null && !found.disabled && found;
    }, 10_000);
    const stopped = button === undefined ? null : [...(button.parentElement?.querySelectorAll("p") ?? [])].map((line) => line.textContent);
    const clicked = performance.now();
    button?.click();
    const running = await until(() => {
      const toggle = document.querySelector<HTMLButtonElement>("#autostart");
      return document.querySelector('[data-test="restart-engine"]') === null && toggle !== null && !toggle.disabled && toggle;
    }, 60_000);
    const millis = Math.round(performance.now() - clicked);
    const answered = running !== undefined && (await answers());
    await settle();
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent);
    return { stopped, recovered: answered && alerts.length === 0, answered, alerts, millis, version: document.querySelector("section p.font-medium")?.textContent ?? null };
  },

  "revoke-during-write": async () => {
    await visit("/inbox/m0003");
    await until(() => document.querySelector('[data-test="toggle-read"]'));
    feed.answer = "lost";
    document.querySelector<HTMLElement>('[data-test="toggle-read"]')?.click();
    feed.revoke();
    await settle();
    await settle();
    return { writes: feed.writes, stored: loadSaved().intents.length };
  },

  "revoke-in-click": async () => {
    await visit("/inbox/m0003");
    await until(() => document.querySelector('[data-test="toggle-read"]'));
    feed.answer = "lost";
    document.querySelector<HTMLElement>('[data-test="toggle-read"]')?.click();
    await until(() => document.querySelector('[data-test="intent"][data-state="unconfirmed"]'), 3_000);
    feed.answer = "stored";
    const revokeFirst = () => feed.revoke();
    document.addEventListener("click", revokeFirst, { capture: true, once: true });
    document.querySelector<HTMLElement>('[data-test="toggle-read"]')?.click();
    await settle();
    await settle();
    return { stored: loadSaved().intents.length };
  },

  "regrant-in-click": async () => {
    feed.answer = "lost";
    for (const id of ["m0003", "m0004"]) {
      await visit(`/inbox/${id}`);
      await until(() => document.querySelector('[data-test="toggle-read"]'));
      document.querySelector<HTMLElement>('[data-test="toggle-read"]')?.click();
      await until(() => document.querySelector('[data-test="intent"][data-state="unconfirmed"]'), 3_000);
    }
    feed.answer = "stored";
    const regrantFirst = () => {
      feed.revoke();
      feed.grant();
    };
    document.addEventListener("click", regrantFirst, { capture: true, once: true });
    document.querySelector<HTMLElement>('[data-test="toggle-read"]')?.click();
    await settle();
    await settle();
    return { stored: loadSaved().intents.length };
  },

  "regrant-during-write": async () => {
    await visit("/inbox/m0003");
    await until(() => document.querySelector('[data-test="toggle-read"]'));
    feed.answer = "lost";
    document.querySelector<HTMLElement>('[data-test="toggle-read"]')?.click();
    feed.revoke();
    feed.grant();
    await settle();
    await settle();
    return { writes: feed.writes, stored: loadSaved().intents.length };
  },

  "revoke-elsewhere": async () => {
    await visit("/settings");
    await until(() => feed.subscribers() === 0);
    const storedBefore = loadSaved().intents.length;
    feed.revoke();
    return { subscribers: feed.subscribers(), storedBefore, stored: loadSaved().intents.length };
  },

  revoke: async () => {
    await visit("/inbox/m0001");
    await until(() => options().length > 0);
    await settle();
    const rowsBefore = options().length;
    const subscribersBefore = feed.subscribers();
    const intentsBefore = loadSaved().intents.length;
    await task();
    let observed = 0;
    const checked = new Promise<Report>((resolve) => {
      requestAnimationFrame((painted) => {
        resolve({
          nextFrameMillis: Math.round((painted - observed) * 10) / 10,
          rowsAtNextFrame: options().length,
          subjectsAtNextFrame: shownSubjects().length,
          revokedShown: document.querySelector('[data-test="inbox-revoked"]') !== null,
          subscribersAtNextFrame: feed.subscribers(),
          intentsAtNextFrame: loadSaved().intents.length,
        });
      });
    });
    observed = performance.now();
    feed.revoke();
    const report = await checked;
    await settle();
    return { rowsBefore, subscribersBefore, intentsBefore, ...report, subscribersAfter: feed.subscribers() };
  },
};

export const installGate = () => {
  Object.assign(window, {
    __OWNMCP_GATE__: {
      signedOut: setSignedOut,
      run: async (name: string) => {
        const check = checks[name];
        const report = check === undefined ? { error: `no check ${name}` } : await check().catch((error: unknown) => ({ error: String(error) }));
        await shown(`gate ${name} ${JSON.stringify(report)}`);
        return report;
      },
    },
  });
};
