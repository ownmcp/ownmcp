type SignedOut = { readonly signedOut: boolean };

type Connected = ({ readonly _tag: "Active" } | { readonly _tag: "Paused" }) & { readonly connection: number } & SignedOut;

type Disconnected = { readonly _tag: "Disconnected"; readonly connection: number };

type Deleting = { readonly _tag: "Deleting"; readonly connection: number };

type Erased = { readonly _tag: "Erased"; readonly connection: number };

export type Account = Connected | Disconnected | Deleting | Erased;

export type AccountEvent = { readonly _tag: "Pause" | "Resume" | "Disconnect" | "Delete" | "Forget" | "Erase" } | { readonly _tag: "Connect" | "SignedOutSeen" | "SignedInSeen"; readonly connection: number };

export type Step = { readonly _tag: "Moved"; readonly account: Account } | { readonly _tag: "Unchanged"; readonly account: Account } | { readonly _tag: "Refused"; readonly reason: "connected" | "disconnected" | "deleting" | "erased" } | { readonly _tag: "Stale" };

const unchanged = (account: Account): Step => ({ _tag: "Unchanged", account });

const refused = (reason: Extract<Step, { readonly _tag: "Refused" }>["reason"]): Step => ({ _tag: "Refused", reason });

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
    case "Delete":
      return refused("connected");
    case "Forget":
    case "Erase":
      return stale;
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
      return refused("disconnected");
    case "Disconnect":
      return unchanged(account);
    case "Delete":
      return moved({ ...account, connection: account.connection + 1 });
    case "Forget":
      return moved({ ...account, _tag: "Deleting" });
    case "Erase":
      return moved({ ...account, _tag: "Erased" });
    case "Connect":
      return moved({ _tag: "Active", connection: account.connection + 1, signedOut: false });
    case "SignedOutSeen":
    case "SignedInSeen":
      return stale;
  }
};

const whileDeleting = (account: Deleting, event: AccountEvent): Step => {
  switch (event._tag) {
    case "Pause":
    case "Resume":
    case "Disconnect":
      return refused("deleting");
    case "Delete":
    case "Forget":
      return unchanged(account);
    case "Erase":
      return moved({ ...account, _tag: "Erased" });
    case "Connect":
    case "SignedOutSeen":
    case "SignedInSeen":
      return stale;
  }
};

export const firstConnection = { _tag: "Active", connection: 1, signedOut: false } satisfies Account;

export const next = (account: Account, event: AccountEvent): Step => {
  if ("connection" in event && event.connection !== account.connection) return stale;
  switch (account._tag) {
    case "Active":
    case "Paused":
      return whileConnected(account, event);
    case "Disconnected":
      return whileDisconnected(account, event);
    case "Deleting":
      return whileDeleting(account, event);
    case "Erased":
      return "connection" in event ? stale : refused("erased");
  }
};
