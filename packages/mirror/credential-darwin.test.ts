import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { credentialId, missing, ready, removal, unavailable } from "./credential.ts";
import { type Damage, damaged, keychainOf, lock, newDefaultKeychain, newDefaultOf, privateKeychain, repaired, security } from "./test/keychain.ts";
import { keyOf } from "./test/support.ts";

const childFile = path.join(import.meta.dir, "test", "keychain-child.ts");

const item = (account: string) => ["-s", "dev.ownmcp.desktop", "-a", credentialId({ purpose: "mirror", account, generation: "g1" })];

const hexOf = (seed: number) => Buffer.from(keyOf(seed)).toString("hex");

const foundOf = (seed: number) => ({ _tag: "Found", digest: createHash("sha256").update(keyOf(seed)).digest("hex") });

const steps = async (home: string, settings: { readonly tool?: string; readonly afterCheck?: "lock" | "changeDefault" }, ...words: ReadonlyArray<string>) => {
  const child = Bun.spawn([process.execPath, childFile, JSON.stringify(settings), ...words], { env: { ...process.env, HOME: home }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  if (code !== 0) throw new Error(`the child ended with ${code}: ${stderr}`);
  const answers: ReadonlyArray<unknown> = JSON.parse(stdout);
  return { answers, printed: `${stdout}${stderr}` };
};

const emptyHome = async <A>(use: (home: string) => Promise<A>, name = "ownmcp-keychain-") => {
  const home = mkdtempSync(path.join("/tmp", name));
  try {
    return await use(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const keychainHome = <A>(use: (home: string) => Promise<A>, name?: string) =>
  emptyHome(async (home) => {
    const remove = await privateKeychain(home);
    try {
      return await use(home);
    } finally {
      await remove();
    }
  }, name);

const executable = (home: string, name: string, body: string) => {
  const file = path.join(home, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};

const dialogScript = `ObjC.import("CoreGraphics");
const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID));
let count = 0;
for (let index = 0; index < list.count; index++) if (ObjC.unwrap(list.objectAtIndex(index).objectForKey("kCGWindowOwnerName")) === "SecurityAgent") count++;
count`;

const dialogs = () => Number(Bun.spawnSync(["osascript", "-l", "JavaScript", "-e", dialogScript]).stdout.toString());

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform !== "darwin")("the Keychain credential service", () => {
  test("a created key is found by another process, rests as its 64 hex characters, survives a second creation and is missing after its removal", async () => {
    await keychainHome(async (home) => {
      const { answers: made } = await steps(home, {}, "lookup:a", "create:a:1", "create:a:2");
      const { stdout } = await security(home, "find-generic-password", ...item("a"), "-w");
      const { answers: later } = await steps(home, {}, "lookup:a", "lookup:A", "remove:a", "lookup:a", "remove:a");
      expect({ made, stored: stdout, later }).toEqual({ made: [missing, foundOf(1), foundOf(1)], stored: `${hexOf(1)}\n`, later: [foundOf(1), missing, removal, missing, missing] });
    });
  });

  test("eight creators in two processes get one key", async () => {
    await keychainHome(async (home) => {
      const [first, second] = await Promise.all([steps(home, {}, "race:a:1"), steps(home, {}, "race:a:11")]);
      const winners = new Set([first.answers, second.answers].flat(2).map((answer) => JSON.stringify(answer)));
      const { answers: kept } = await steps(home, {}, "lookup:a");
      expect(winners).toEqual(new Set(kept.map((answer) => JSON.stringify(answer))));
    });
  });

  test("a locked Keychain reads ItemLocked for its key and DefaultLocked for everything else and opens no dialog, and the same process finds the key after the unlock", async () => {
    await keychainHome(async (home) => {
      const before = dialogs();
      const [held, locked] = [unavailable("ItemLocked"), unavailable("DefaultLocked")];
      const { answers } = await steps(home, {}, "create:a:1", "keyring", "lock", "lookup:a", "lookup:b", "create:b:2", "remove:a", "keyring", "unlock", "lookup:a", "lookup:b");
      expect({ answers, opened: dialogs() - before }).toEqual({ answers: [foundOf(1), ready, null, held, locked, locked, held, locked, null, foundOf(1), missing], opened: 0 });
    });
  });

  test("a key in a locked Keychain that is no longer the default reads ItemLocked and opens no dialog, other keys work, and the same process finds the key after the unlock", async () => {
    await keychainHome(async (home) => {
      await steps(home, {}, "create:a:1");
      const remove = await newDefaultKeychain(home);
      try {
        const before = dialogs();
        const locked = unavailable("ItemLocked");
        const { answers } = await steps(home, {}, "lookup:a", "lock", "lookup:a", "lookup:a", "remove:a", "keyring", "create:b:2", "lookup:b", "lookup:c", "unlock", "lookup:a");
        expect({ answers, opened: dialogs() - before }).toEqual({ answers: [foundOf(1), null, locked, locked, locked, ready, foundOf(2), foundOf(2), missing, null, foundOf(1)], opened: 0 });
      } finally {
        await remove();
      }
    });
  });

  test("a key in an unlocked Keychain is found and removed while the default Keychain is locked, and a new key is not made", async () => {
    await keychainHome(async (home) => {
      await steps(home, {}, "create:a:1");
      const remove = await newDefaultKeychain(home);
      try {
        await lock(home, newDefaultOf(home));
        const before = dialogs();
        const locked = unavailable("DefaultLocked");
        const { answers } = await steps(home, {}, "keyring", "lookup:a", "create:b:2", "lookup:b", "remove:a", "lookup:a");
        expect({ answers, opened: dialogs() - before }).toEqual({ answers: [locked, foundOf(1), locked, locked, removal, locked], opened: 0 });
      } finally {
        await remove();
      }
    });
  });

  test("a new key reads DefaultLocked and opens no dialog when the default Keychain changed to a locked one while the process runs, and goes into the new one after the unlock", async () => {
    await keychainHome(async (home) => {
      const before = dialogs();
      const { answers } = await steps(home, {}, "create:a:1", "changeDefault", "create:b:2", "lookup:b", "lookup:a", "unlockDefault", "create:b:2", "lookup:b", "remove:a");
      const { code } = await security(home, "find-generic-password", ...item("b"), newDefaultOf(home));
      expect({ answers, code, opened: dialogs() - before }).toEqual({ answers: [foundOf(1), null, unavailable("DefaultLocked"), unavailable("DefaultLocked"), foundOf(1), null, foundOf(2), foundOf(2), removal], code: 0, opened: 0 });
    });
  });

  test("a new key goes into the Keychain that was checked and opens no dialog when the default Keychain changes to a locked one right after the check", async () => {
    await keychainHome(async (home) => {
      const before = dialogs();
      const { answers } = await steps(home, { afterCheck: "changeDefault" }, "create:a:1");
      const { code } = await security(home, "find-generic-password", ...item("a"), keychainOf(home));
      expect({ answers, code, opened: dialogs() - before }).toEqual({ answers: [foundOf(1)], code: 0, opened: 0 });
    });
  });

  test.each([
    ["a space", "ownmcp key-"],
    ["quotes and a backslash", 'ownmcp "key" \\ chain-'],
    ["an umlaut", "ownmcp-schl\u00fcssel-"],
  ])("a home folder with %s in its name keeps its keys", async (_, name) => {
    await keychainHome(async (home) => {
      expect((await steps(home, {}, "create:a:1", "lookup:a", "remove:a")).answers).toEqual([foundOf(1), foundOf(1), removal]);
    }, name);
  });

  test("a tool that gives no answer is ended after 5 seconds, and the Keychain reads DefaultLocked if it locked after the check and Indeterminate if not", async () => {
    const waited = (afterCheck: "lock" | undefined) =>
      keychainHome(async (home) => {
        const pid = path.join(home, "pid");
        const late = path.join(home, "late");
        const tool = executable(home, "waiting", `echo $$ > "${pid}"\nsleep 10 > /dev/null\necho > "${late}"`);
        const { answers } = await steps(home, { tool, ...(afterCheck === undefined ? {} : { afterCheck }) }, "lookup:a");
        return { answers, alive: alive(Number(readFileSync(pid, "utf8"))), finished: existsSync(late) };
      });
    expect(await Promise.all([waited(undefined), waited("lock")])).toEqual([
      { answers: [unavailable("Indeterminate")], alive: false, finished: false },
      { answers: [unavailable("DefaultLocked")], alive: false, finished: false },
    ]);
  });

  test("a tool that ends with another code reads Indeterminate, never Missing", async () => {
    await keychainHome(async (home) => {
      const { answers } = await steps(home, { tool: executable(home, "broken", "exit 1") }, "lookup:a", "remove:a", "create:a:1");
      expect(answers).toEqual([unavailable("Indeterminate"), unavailable("Indeterminate"), unavailable("Indeterminate")]);
    });
  });

  test.each<Damage>(["moved", "unreadable", "overwritten"])("a Keychain whose file was %s never reads Missing, in a running process and in a new one, and its key is found when the file is back", async (damage) => {
    await keychainHome(async (home) => {
      const { answers: running } = await steps(home, {}, "create:a:1", `damage:${damage}`, "lookup:a", "remove:a");
      const { answers: started } = await steps(home, {}, "lookup:a", "remove:a");
      repaired(home);
      const { answers: later } = await steps(home, {}, "lookup:a");
      const unsure = expect.objectContaining({ _tag: "Unavailable" });
      expect({ running, started, later }).toEqual({ running: [foundOf(1), null, unsure, unsure], started: [unsure, unsure], later: [foundOf(1)] });
    });
  });

  test("no argument of a running process and no output of the engine's process holds the key while it is created, found and removed", async () => {
    await keychainHome(async (home) => {
      const listings = path.join(home, "listing");
      const tool = executable(home, "listed", `ps -axww -o args > "${listings}.$$"\nexec /usr/bin/security "$@"`);
      const { answers, printed } = await steps(home, { tool }, "create:a:1", "lookup:a", "remove:a");
      const listed = readdirSync(home).filter((name) => name.startsWith("listing.")).map((name) => readFileSync(path.join(home, name), "utf8"));
      const forms = [hexOf(1), Buffer.from(keyOf(1)).toString("base64"), Buffer.from(keyOf(1)).toString("latin1")];
      expect({
        answers,
        watched: listed.map((text) => text.includes(tool)),
        found: forms.filter((form) => [...listed, printed].some((text) => text.includes(form))),
      }).toEqual({ answers: [foundOf(1), foundOf(1), removal], watched: [true, true, true, true], found: [] });
    });
  });

  test("an item that holds something else than 64 hex characters reads Malformed", async () => {
    await keychainHome(async (home) => {
      const stored = ["k".repeat(32), hexOf(1).slice(2), `${hexOf(1)}00`, hexOf(1).toUpperCase()];
      for (const [index, value] of stored.entries()) await security(home, "add-generic-password", ...item(`${index}`), "-w", value);
      const { answers } = await steps(home, {}, ...stored.keys().map((index) => `lookup:${index}`));
      expect(answers).toEqual(stored.map(() => unavailable("Malformed")));
    });
  });

  test("an account whose line the tool would split reads Indeterminate and leaves no item", async () => {
    await keychainHome(async (home) => {
      const account = "a".repeat(2_000);
      expect((await steps(home, {}, `create:${account}:1`, `lookup:${account}`)).answers).toEqual([unavailable("Indeterminate"), missing]);
    });
  });

  test("a user without a default Keychain reads DefaultAbsent, and a creation makes none", async () => {
    await emptyHome(async (home) => {
      const { answers } = await steps(home, {}, "lookup:a", "create:a:1", "keyring");
      expect({ answers, made: existsSync(path.join(home, "Library", "Keychains")) }).toEqual({ answers: [unavailable("DefaultAbsent"), unavailable("DefaultAbsent"), unavailable("DefaultAbsent")], made: false });
    });
  });
});
