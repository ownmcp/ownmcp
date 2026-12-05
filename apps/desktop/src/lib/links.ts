import { sectionPath } from "./routes.ts";

export type Place = "default" | "settings";

export type Entry = string | { readonly place: Place };

export type Link = readonly [number: number, entry: Entry];

export type Delivery = readonly [subscription: number, links: readonly Link[]];

export type Listen = (onDelivery: (delivery: Delivery) => void) => Promise<unknown>;

export type Follow = {
  readonly open: (url: string, replace: boolean) => void;
  readonly go: (path: string, replace: boolean) => void;
  readonly committed: () => Promise<unknown>;
  readonly applied: (subscription: number, number: number) => Promise<unknown>;
  readonly report: () => unknown;
};

const places = { default: "/", settings: sectionPath("settings") } satisfies Record<Place, string>;

export const followLinks = (listen: Listen, { open, go, committed, applied, report }: Follow) => {
  let first = true;
  let highest = 0;
  return listen(([subscription, links]) => {
    const fresh = links.filter(([number]) => number > highest);
    fresh.forEach(([, entry], index) => (typeof entry === "string" ? open(entry, first && index === 0) : go(places[entry.place], first && index === 0)));
    first = false;
    if (fresh.length === 0) {
      void report();
      return;
    }
    highest = Math.max(highest, ...fresh.map(([number]) => number));
    const number = highest;
    void committed()
      .then(() => applied(subscription, number))
      .then(report, report);
  });
};
