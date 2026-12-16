export type Rendered = { readonly location: string; readonly visit: number; readonly heading: string };

type Navigation = { readonly location: string; readonly heading: string | undefined; readonly from: number; readonly order: number };

export const renderCommits = (read: () => Rendered, later: (next: () => void) => void) => {
  let chain = Promise.resolve();
  let started: Navigation | undefined;
  let navigations = 0;
  const rendered = (navigation: Navigation) =>
    new Promise<void>((resolve) => {
      const check = () => {
        const now = read();
        const superseded = navigation.order < navigations;
        if (now.visit > navigation.from && (superseded || (now.location === navigation.location && (navigation.heading === undefined || now.heading === navigation.heading)))) resolve();
        else later(check);
      };
      check();
    });
  return {
    go: (location: string, heading: string | undefined) => {
      navigations += 1;
      started = { location, heading, from: read().visit, order: navigations };
    },
    committed: () => {
      const navigation = started;
      started = undefined;
      const own = navigation === undefined ? undefined : rendered(navigation);
      chain = chain.then(() => own);
      return chain;
    },
  };
};
