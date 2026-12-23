export type Rendered = { readonly location: string; readonly visit: number; readonly arrivals: number; readonly heading: string; readonly settled: boolean };

type Navigation = { readonly location: string; readonly heading: string | undefined; readonly from: number; readonly arrivals: number };

const done = (navigation: Navigation, now: Rendered) =>
  now.visit > navigation.from &&
  (now.arrivals > navigation.arrivals || (now.location === navigation.location && now.settled && (navigation.heading === undefined || now.heading === navigation.heading)));

export const renderCommits = (read: () => Rendered, later: (next: () => void) => void) => {
  let chain = Promise.resolve();
  let started: Navigation | undefined;
  let latest: Navigation | undefined;
  let linked = 0;
  const rendered = (navigation: Navigation) =>
    new Promise<void>((resolve) => {
      const check = () => (done(latest ?? navigation, read()) ? resolve() : later(check));
      check();
    });
  return {
    go: (location: string, heading: string | undefined) => {
      const now = read();
      const arriving = now.location === location ? 0 : 1;
      started = { location, heading, from: now.visit, arrivals: now.arrivals + arriving };
      latest = started;
      linked += arriving;
    },
    visited: () => Math.max(read().arrivals, latest?.arrivals ?? 0) - linked,
    committed: () => {
      const navigation = started;
      started = undefined;
      const own = navigation === undefined ? undefined : rendered(navigation);
      chain = chain.then(() => own);
      return chain;
    },
  };
};
