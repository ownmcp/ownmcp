export type SeededState = "active" | "paused" | "signedOut" | "disconnected";

export type Seeds = { readonly [label: string]: SeededState };

export type Start = { readonly root: string; readonly accounts: Seeds; readonly chrome: boolean | "silent check" };

export type Person = "a" | "b" | "nobody";

export type Held = "read" | "write";

export type Order =
  | { readonly do: "hold"; readonly kind: Held }
  | { readonly do: "release" }
  | { readonly do: "signIn"; readonly subject: string; readonly account?: string }
  | { readonly do: "block" | "unblock"; readonly account: string }
  | { readonly do: "person"; readonly person: Person }
  | { readonly do: "signOut" | "minuteLater" | "chromeAnswers" };

export type Listening = { readonly endpoint: string; readonly installation: string };
