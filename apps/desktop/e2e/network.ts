import type { Page } from "@playwright/test";
import { nextStepsOn, type RouteShown, type RouteState, stepCommands } from "@ownmcp.dev/contracts/tailscale";
import { running } from "./fixture.ts";
import type { MockedShell } from "./ipc.ts";

type Shown = typeof RouteShown.Encoded;

export const address = "https://studio.tail7f3k.ts.net/mcp";

const off: ReadonlySet<RouteState> = new Set(["off", "off_unsaved", "unmeasured", "stopping", "withdrawal_unverified"]);

export const inState = (state: RouteState, { system = "linux", ...more }: Partial<Shown> & { readonly system?: Parameters<typeof nextStepsOn>[0] } = {}): Shown => {
  const [next, command] = [nextStepsOn(system)[state], stepCommands[state]];
  return { on: !off.has(state), state, ...(next === null ? {} : { next }), ...(command === undefined ? {} : { command }), ...(state === "ready" ? { address } : {}), captive: "unknown", ...more };
};

export const observed = (phase: NonNullable<Shown["observation"]>["phase"], outcome: NonNullable<Shown["observation"]>["outcome"], at: string) =>
  ({ task: "tailscale route", route: "private_network", destination: "Tailscale HTTPS on this device", phase, outcome, at }) as const;

export const setRoute = (page: Page, change: Partial<MockedShell["route"]>) =>
  page.evaluate((change) => {
    window.ownmcpShell.route = { ...window.ownmcpShell.route, ...change };
  }, change);

export const routeTurns = (page: Page) => page.evaluate(() => window.ownmcpShell.routeTurns);

export const openPage = async (page: Page, path: string, route: Partial<MockedShell["route"]>) => {
  await page.goto(path);
  await setRoute(page, route);
  await running(page);
};

export const networkView = (page: Page) => {
  const panel = page.locator("[data-location]");
  return {
    panel,
    toggle: page.getByRole("switch", { name: "Tailscale HTTPS", exact: true }),
    state: panel.getByRole("status").filter({ has: page.locator("p.font-medium") }),
    buttons: panel.getByRole("button"),
    button: (name: string) => panel.getByRole("button", { name, exact: true }),
    alert: panel.getByRole("alert"),
  };
};
