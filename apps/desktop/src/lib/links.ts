export type Link = readonly [number: number, url: string];

export type Delivery = readonly [subscription: number, links: readonly Link[]];

export type Listen = (onDelivery: (delivery: Delivery) => void) => Promise<unknown>;

export type Follow = {
  readonly open: (url: string, replace: boolean) => void;
  readonly committed: () => Promise<unknown>;
  readonly applied: (subscription: number, number: number) => Promise<unknown>;
  readonly report: () => unknown;
};

export const followLinks = (listen: Listen, { open, committed, applied, report }: Follow) => {
  let first = true;
  let highest = 0;
  return listen(([subscription, links]) => {
    const fresh = links.filter(([number]) => number > highest);
    fresh.forEach(([, url], index) => open(url, first && index === 0));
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
