export type NeedState = "signedOut" | "checkpoint";

export const needsPerson = (state: string): state is NeedState => state === "signedOut" || state === "checkpoint";

export const needWords: { readonly [S in NeedState]: (site: string) => { readonly title: string; readonly text: string } } = {
  signedOut: (site) => ({ title: `You are signed out of ${site}`, text: `Assistants and apps cannot reach ${site} until you sign in again.` }),
  checkpoint: (site) => ({ title: `${site} wants to confirm that it is you`, text: `Assistants and apps cannot reach ${site} until that is done.` }),
};
