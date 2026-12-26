export type Mark = "SignedOut" | "AccountCheckpoint";

type Signs = { readonly signedOut: boolean; readonly checkpoint: boolean; readonly unauthorizedAt: number | undefined };

type Connected = ({ readonly _tag: "Active" } | { readonly _tag: "Paused" }) & { readonly connection: number } & Signs;

type Disconnected = { readonly _tag: "Disconnected"; readonly connection: number };

type Deleting = { readonly _tag: "Deleting"; readonly connection: number };

type Erased = { readonly _tag: "Erased"; readonly connection: number };

export type Account = Connected | Disconnected | Deleting | Erased;

export type AccountEvent = { readonly _tag: "Pause" | "Resume" | "Disconnect" | "Delete" | "Forget" | "Erase" | "RecipeReplaced" } | { readonly _tag: "Connect" | "SignedOutSeen" | "CheckpointSeen" | "SignedInSeen"; readonly connection: number } | { readonly _tag: "UnauthorizedSeen"; readonly connection: number; readonly at: number };

export type Step = { readonly _tag: "Moved"; readonly account: Account } | { readonly _tag: "Unchanged"; readonly account: Account } | { readonly _tag: "Refused"; readonly reason: "connected" | "disconnected" | "deleting" | "erased" } | { readonly _tag: "Stale" };

const unchanged = (account: Account): Step => ({ _tag: "Unchanged", account });

const refused = (reason: Extract<Step, { readonly _tag: "Refused" }>["reason"]): Step => ({ _tag: "Refused", reason });

const stale: Step = { _tag: "Stale" };

const moved = (account: Account): Step => ({ _tag: "Moved", account });

const noSigns: Signs = { signedOut: false, checkpoint: false, unauthorizedAt: undefined };

const surelySignedOutAfter = 60_000;

const signedOut = (account: Connected) => (account.signedOut ? unchanged(account) : moved({ ...account, signedOut: true, unauthorizedAt: undefined }));

const unauthorized = (account: Connected, at: number) => {
  const { unauthorizedAt: first } = account;
  if (account.signedOut) return unchanged(account);
  if (first === undefined || at < first) return moved({ ...account, unauthorizedAt: at });
  return at - first < surelySignedOutAfter ? unchanged(account) : signedOut(account);
};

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
      return moved({ ...account, ...noSigns, connection: account.connection + 1 });
    case "SignedOutSeen":
      return signedOut(account);
    case "UnauthorizedSeen":
      return unauthorized(account, event.at);
    case "CheckpointSeen":
      return account.checkpoint ? unchanged(account) : moved({ ...account, checkpoint: true });
    case "SignedInSeen":
      return account.unauthorizedAt === undefined ? unchanged(account) : moved({ ...account, unauthorizedAt: undefined });
    case "RecipeReplaced":
      return account.signedOut || account.checkpoint || account.unauthorizedAt !== undefined ? moved({ ...account, ...noSigns }) : unchanged(account);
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
      return moved({ _tag: "Active", connection: account.connection + 1, ...noSigns });
    case "RecipeReplaced":
      return unchanged(account);
    case "SignedOutSeen":
    case "UnauthorizedSeen":
    case "CheckpointSeen":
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
    case "RecipeReplaced":
      return unchanged(account);
    case "Erase":
      return moved({ ...account, _tag: "Erased" });
    case "Connect":
    case "SignedOutSeen":
    case "UnauthorizedSeen":
    case "CheckpointSeen":
    case "SignedInSeen":
      return stale;
  }
};

export const firstConnection = { _tag: "Active", connection: 1, ...noSigns } satisfies Account;

export const markOf = (account: Account | undefined): Mark | undefined => {
  if (account === undefined || !("signedOut" in account)) return undefined;
  if (account.checkpoint) return "AccountCheckpoint";
  return account.signedOut ? "SignedOut" : undefined;
};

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
