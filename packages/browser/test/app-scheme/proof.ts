export type Evidence = {
  readonly starts: number;
  readonly stuckAt: string | undefined;
  readonly trigger: string | undefined;
  readonly awaitedPage: string;
  readonly loaded: boolean;
  readonly shown: ReadonlyArray<string>;
};

export type Verdict = { readonly valid: true; readonly starts: number } | { readonly valid: false; readonly why: string };

export const verdictOf = ({ starts, stuckAt, trigger, awaitedPage, loaded, shown }: Evidence): Verdict => {
  if (starts > 0) return { valid: true, starts };
  if (stuckAt !== undefined) return { valid: false, why: `the page "${stuckAt}" never came` };
  if (trigger === undefined) return { valid: false, why: "the click or its request never arrived" };
  if (!loaded) return { valid: false, why: `"${awaitedPage}" never loaded, the windows showed: ${shown.join(", ") || "nothing"}` };
  return { valid: true, starts };
};
