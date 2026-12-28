export type SeededState = "active" | "paused" | "signedOut" | "disconnected";

export type Seeds = { readonly [label: string]: SeededState };

export type Trouble = "locked" | "full" | "newer";

export type Start = { readonly root: string; readonly accounts: Seeds; readonly chrome: boolean; readonly registry: boolean; readonly trouble: Trouble | null; readonly at: string | null };

export type Person = "a" | "b" | "nobody";

export type Held = "read" | "write";

export type Standstill = "now" | "the next COMMIT";

export type Order =
  | { readonly do: "hold"; readonly kind: Held }
  | { readonly do: "release" }
  | { readonly do: "mend" }
  | { readonly do: "publish" }
  | { readonly do: "signIn"; readonly subject: string; readonly account?: string }
  | { readonly do: "block" | "unblock"; readonly account: string }
  | { readonly do: "person"; readonly person: Person }
  | { readonly do: "askToWait"; readonly seconds: number }
  | { readonly do: "signOut" | "minuteLater" | "countChromes" }
  | { readonly do: "standStill"; readonly from: Standstill; readonly seconds: number }
  | { readonly do: "claimEntry" | "releaseEntry" | "breakOffConnect" };

export type Listening = { readonly endpoint: string; readonly installation: string };

export type Program = "claude-code" | "codex-cli";

export type Device = { readonly folder: string; readonly programs: ReadonlyArray<Program> };
