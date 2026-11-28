export type Link = readonly [number: number, url: string];

export type Listen = (onLinks: (links: readonly Link[]) => void) => Promise<unknown>;

export const followLinks = (
  listen: Listen,
  open: (url: string, replace: boolean) => void,
  applied: (number: number) => Promise<unknown>,
  report: () => unknown,
) => {
  let first = true;
  let highest = 0;
  return listen((links) => {
    const fresh = links.filter(([number]) => number > highest);
    fresh.forEach(([, url], index) => open(url, first && index === 0));
    first = false;
    if (fresh.length === 0) {
      void report();
      return;
    }
    highest = Math.max(highest, ...fresh.map(([number]) => number));
    void applied(highest).then(report, report);
  });
};
