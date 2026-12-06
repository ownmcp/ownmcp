import { sectionPath } from "./routes.ts";

export type Place = "default" | "settings";

export type Entry = string | { readonly place: Place };

export type Link = readonly [number: number, entry: Entry];

export type Delivery = readonly [subscription: number, links: readonly Link[]];

export type Listen = (onDelivery: (delivery: Delivery) => void) => Promise<unknown>;

export type Follow = {
  readonly path: (url: string) => string | undefined;
  readonly go: (path: string, replace: boolean) => void;
  readonly committed: () => Promise<unknown>;
  readonly applied: (subscription: number, number: number) => Promise<unknown>;
  readonly report: () => unknown;
  readonly pause: (resume: () => void) => unknown;
};

type Pending = { readonly subscription: number; readonly number: number; readonly destination: string | undefined };

export const pace = 150;

const places = { default: "/", settings: sectionPath("settings") } satisfies Record<Place, string>;

export const followLinks = (listen: Listen, { path, go, committed, applied, report, pause }: Follow) => {
  let first = true;
  let highest = 0;
  let pending: Pending | undefined;
  let paused = false;
  const resume = () => {
    paused = false;
    apply();
  };
  const apply = () => {
    if (pending === undefined || paused) return;
    const { subscription, number, destination } = pending;
    if (destination !== undefined) {
      paused = true;
      pause(resume);
      try {
        go(destination, first);
      } catch {
        return;
      }
    }
    first = false;
    pending = undefined;
    void committed()
      .then(() => applied(subscription, number))
      .then(report, report);
  };
  return listen(([subscription, links]) => {
    const fresh = links.filter(([number]) => number > highest);
    if (fresh.length === 0) {
      if (pending === undefined) {
        first = false;
        void report();
      }
      return;
    }
    highest = Math.max(highest, ...fresh.map(([number]) => number));
    const latest = fresh.map(([, entry]) => (typeof entry === "string" ? path(entry) : places[entry.place])).findLast((found) => found !== undefined);
    pending = { subscription, number: highest, destination: latest ?? pending?.destination };
    apply();
  });
};
