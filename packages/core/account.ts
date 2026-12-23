type SignedOut = { readonly signedOut: boolean };

type Connected = ({ readonly _tag: "Active" } | { readonly _tag: "Paused" }) & { readonly connection: number } & SignedOut;

type Disconnected = { readonly _tag: "Disconnected"; readonly connection: number };

export type Account = Connected | Disconnected;

export type AccountEvent = { readonly _tag: "Pause" | "Resume" | "Disconnect" } | { readonly _tag: "Connect" | "SignedOutSeen" | "SignedInSeen"; readonly connection: number };

export type Step = { readonly _tag: "Moved"; readonly account: Account } | { readonly _tag: "Unchanged"; readonly account: Account } | { readonly _tag: "Refused"; readonly reason: "disconnected" } | { readonly _tag: "Stale" };

const unchanged = (account: Account): Step => ({ _tag: "Unchanged", account });

const stale: Step = { _tag: "Stale" };

const moved = (account: Account): Step => ({ _tag: "Moved", account });

const seen = (account: Connected, signedOut: boolean) => (account.signedOut === signedOut ? unchanged(account) : moved({ ...account, signedOut }));

const whileConnected = (account: Connected, event: AccountEvent): Step => {
  switch (event._tag) {
    case "Pause":
      return account._tag === "Paused" ? unchanged(account) : moved({ ...account, _tag: "Paused" });
    case "Resume":
      return account._tag === "Active" ? unchanged(account) : moved({ ...account, _tag: "Active" });
    case "Disconnect":
      return moved({ _tag: "Disconnected", connection: account.connection + 1 });
    case "Connect":
      return moved({ ...account, connection: account.connection + 1, signedOut: false });
    case "SignedOutSeen":
      return seen(account, true);
    case "SignedInSeen":
      return seen(account, false);
  }
};

const whileDisconnected = (account: Disconnected, event: AccountEvent): Step => {
  switch (event._tag) {
    case "Pause":
    case "Resume":
      return { _tag: "Refused", reason: "disconnected" };
    case "Disconnect":
      return unchanged(account);
    case "Connect":
      return moved({ _tag: "Active", connection: account.connection + 1, signedOut: false });
    case "SignedOutSeen":
    case "SignedInSeen":
      return stale;
  }
};

export const firstConnection = { _tag: "Active", connection: 1, signedOut: false } satisfies Account;

export const next = (account: Account, event: AccountEvent): Step => {
  if ("connection" in event && event.connection !== account.connection) return stale;
  return account._tag === "Disconnected" ? whileDisconnected(account, event) : whileConnected(account, event);
};
