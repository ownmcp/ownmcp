import type { Inputs } from "./routes.ts";

const drafts = new Map<string, Inputs>();

export const draftOf = (location: string, linked: Inputs): Inputs => drafts.get(location) ?? linked;

export const keepDraft = (location: string, inputs: Inputs) => {
  drafts.set(location, inputs);
};
