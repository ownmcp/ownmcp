export type SeededState = "active" | "paused" | "signedOut" | "disconnected";

export type Seeds = { readonly [label: string]: SeededState };

export type Start = { readonly root: string; readonly accounts: Seeds };

export type Held = "read" | "write";

export type Listening = { readonly endpoint: string; readonly installation: string };
