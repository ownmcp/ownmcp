import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

type Fault = { readonly name: string; readonly changes: ReadonlyArray<readonly [file: string, before: string, after: string]>; readonly test: string; readonly pattern: string; readonly systems?: ReadonlyArray<NodeJS.Platform>; readonly env?: Readonly<Record<string, string>> };

const state = "packages/core/connect.ts";
const runner = "apps/engine/src/connect.ts";
const actions = "apps/engine/src/account-actions.ts";
const executor = "packages/browser/executor.ts";
const registry = "packages/actions/registry.ts";
const catalog = "apps/engine/src/catalog-actions.ts";

const assistant = "apps/engine/src/assistant-sign-in.test.ts";
const attempts = "apps/engine/src/connect.test.ts";
const engine = "apps/engine/src/signed-out.test.ts";
const windows = "./apps/engine/test/fixture/connect.ts";
const sites = "apps/engine/test/catalog.test.ts";

const cookieSign = "error: \"SignedOut\", sign: \"unauthorized\" }";
const rights = "if (row === undefined || !view.manages(account)) return Result.fail(grantDenied);";
const readable = "if (view === undefined || !held.readers.has(profile) || (held.target.kind === \"repair\" && !view.manages(held.target.account)))";

const faults: Array<Fault> = [
  { name: "a marked account counts as signed in", changes: [[runner, "if (markOf(held) !== undefined || held.unauthorizedAt !== undefined) return", "if (held.unauthorizedAt !== undefined) return"]], test: assistant, pattern: "by the login page of the site" },
  { name: "the first 401 does not count", changes: [[runner, "if (markOf(held) !== undefined || held.unauthorizedAt !== undefined) return", "if (markOf(held) !== undefined) return"]], test: assistant, pattern: "by the first 401" },
  { name: "a signed-in account gets a sign-in", changes: [[runner, "return Result.flatMap(repairNeeded(row), () =>", "return Result.flatMap(row.held?._tag === \"Active\" ? Result.void : repairNeeded(row), () =>"]], test: assistant, pattern: "answers again without a sign-in in between" },
  { name: "a page of the window is asked for a fourth time", changes: [["apps/engine/src/sign-in-arrival.ts", "[1, 15, 60].map(", "[1, 15, 60, 75].map("]], test: assistant, pattern: "while nobody acts" },
  { name: "a start does not join", changes: [[runner, "const held = liveIn(same) ?? lastIn(same);\n    if (held !== undefined && (!isOver(held)", "const held = lastIn(same);\n    if (held !== undefined && (Date.now() < 0"]], test: assistant, pattern: "while nobody acts" },
  { name: "a grant to read is enough", changes: [[actions, "manages: (account) => managesAccount(grant, resources, account),", "manages: (account) => resources.some((held) => held.account === account && resourceLevel(grant, held) !== \"none\"),"]], test: assistant, pattern: "with a grant to read alone" },
  { name: "no grant is needed", changes: [[runner, rights, "if (row === undefined) return Result.fail(grantDenied);"]], test: assistant, pattern: "without a grant" },
  { name: "an absent account has its own answer", changes: [[runner, rights, "if (row === undefined) return Result.fail(unknownAccount(account));\n    if (!view.manages(account)) return Result.fail(grantDenied);"]], test: assistant, pattern: "without a grant" },
  { name: "the tool needs no desktop control", changes: [["apps/engine/src/daemon.ts", "desktopControl(name)\n        ?", "desktopControl(name) && name !== \"ownmcp_account_connect\"\n        ?"], ["apps/engine/src/daemon.ts", "(on || !desktopControl(name))", "(on || name === \"ownmcp_account_connect\" || !desktopControl(name))"], [actions, "=> desktopControl && disconnected !== true;", "=> desktopControl !== undefined && disconnected !== true;"]], test: assistant, pattern: "without desktop control" },
  { name: "a connected account that is not visible shows as the limit", changes: [[runner, "if (connected.some(({ account }) => !view.sees(account))) return Result.fail(grantDenied);\n", ""]], test: assistant, pattern: "it cannot see takes no sign-in" },
  { name: "the repair of an account that is not visible is joined", changes: [[runner, "return held.target.kind === \"repair\" && !view.manages(held.target.account) ? Result.fail(grantDenied) : Result.succeed({ held });", "return Result.succeed({ held });"]], test: assistant, pattern: "while the user repairs such an account" },
  { name: "the ended repair of an account that is not visible is forgotten", changes: [[runner, "const same = among((target) => target.integration === integration);\n    const held = liveIn(same) ?? lastIn(same);", "const same = among((target) => target.integration === integration);\n    const held = liveIn(same) ?? lastIn(addsOf(integration));"]], test: assistant, pattern: "while the user repairs such an account" },
  { name: "an assistant presents and cancels", changes: [[actions, "return yield* (guest === undefined ? connects[request.form](request.attempt) : Effect.fail(grantDenied));", "return yield* connects[request.form](request.attempt);"]], test: assistant, pattern: "belongs to the person" },
  { name: "everybody follows every attempt", changes: [[runner, readable, "if (view === undefined || (held.target.kind === \"repair\" && !view.manages(held.target.account)))"]], test: assistant, pattern: "can be followed by the assistants" },
  { name: "a joined attempt cannot be followed", changes: [[runner, "held.readers.add(profile);", "if (\"begins\" in choice.success) held.readers.add(profile);"]], test: assistant, pattern: "can be followed by the assistants" },
  { name: "a withdrawn grant is not seen", changes: [[runner, readable, "if (view === undefined || !held.readers.has(profile))"]], test: assistant, pattern: "once the user withdrew the grant" },
  { name: "a withdrawn desktop control is not seen", changes: [[actions, "=> desktopControl && disconnected !== true;", "=> desktopControl !== undefined && disconnected !== true;"]], test: assistant, pattern: "once the user withdrew desktop control" },
  { name: "the right is checked before the wait alone", changes: [[runner, "const { rows, view, held } = yield* allowed;\n      return yield*", "const { rows, view, held } = first;\n      return yield*"], [runner, "const { held: before } = yield* allowed;", "const first = yield* allowed;\n      const { held: before } = first;"]], test: assistant, pattern: "a follow that waits with ReceiptUnavailable" },
  { name: "connected always names the account", changes: [[runner, "phase.account !== undefined && !view.sees(phase.account) ?", "phase.account === undefined ?"]], test: assistant, pattern: "names the account it connected only" },
  { name: "connected never names the account to an assistant", changes: [[runner, "phase.account !== undefined && !view.sees(phase.account) ?", "phase.account !== undefined ?"]], test: assistant, pattern: "names the account it connected only" },
  { name: "a closed window holds nothing", changes: [[runner, "return givenUp > 0 || state.result.by !== \"engine\";", "return givenUp > 0 || state.result.by === \"caller\";"]], test: assistant, pattern: "by a closed window" },
  { name: "a cancel holds nothing", changes: [[runner, "return givenUp > 0 || state.result.by !== \"engine\";", "return givenUp > 0 || state.result.by === \"window\";"]], test: assistant, pattern: "by a cancel in the app" },
  { name: "a cancel before the window is prepared holds nothing", changes: [[runner, "return givenUp > 0 || state.result.by !== \"engine\";", "return givenUp > 0 || (prepared && state.result.by !== \"engine\");"]], test: assistant, pattern: "before its window is prepared" },
  { name: "a failed check holds nothing", changes: [[runner, "return prepared && state.result.error._tag !== \"BrowserMissing\";", "return false;"]], test: assistant, pattern: "by a failed check" },
  { name: "the hold ends after nine minutes", changes: [[runner, "now - endedAt >= keptFor", "now - endedAt >= keptFor * 0.9"]], test: assistant, pattern: "is the answer to every start" },
  { name: "the hold never ends", changes: [[runner, "state._tag !== \"Ended\" || now - endedAt >= keptFor", "state._tag !== \"Ended\" || now < endedAt"], [runner, "now - held.endedAt > keptFor) attempts.delete", "now < held.endedAt) attempts.delete"]], test: assistant, pattern: "is the answer to every start" },
  { name: "the first end counts and not the last", changes: [[runner, "one.endedAt >= last.endedAt ? one : last", "one.endedAt < last.endedAt ? one : last"]], test: assistant, pattern: "holds no start of the person" },
  { name: "a failure of the preparation holds", changes: [[runner, "return prepared && state.result.error._tag", "return state.result.error._tag"]], test: assistant, pattern: "the keychain was locked" },
  { name: "an assistant escapes the hold with a disconnect", changes: [[actions, "givingUp(account, Effect.flatMap(disconnecting(account), (step) => answerOf(account, step)))", "Effect.flatMap(disconnecting(account), (step) => answerOf(account, step))"]], test: assistant, pattern: "the assistant itself disconnected" },
  { name: "a disconnect of the user holds", changes: [[actions, "(yield* Principal)._tag === \"Owner\" ? change :", "(yield* Principal)._tag === undefined ? change :"]], test: assistant, pattern: "a new sign-in at the site starts at once" },
  { name: "a paused account gets a sign-in", changes: [[runner, "      return Result.fail({ _tag: \"AccountPaused\" });", "      return Result.void;"]], test: assistant, pattern: "gets none while it is paused" },
  { name: "a disconnected account comes back without the user", changes: [[runner, "      return Result.fail(refusedAt(\"/account\", \"This account is disconnected. Ask the user to connect it in the OwnMCP app.\"));", "      return Result.void;"]], test: assistant, pattern: "stays disconnected" },
  { name: "the limit at the end names an account that is not visible", changes: [[runner, "error._tag === \"AccountLimitReached\" && connectedAt", "error._tag === \"AccountPaused\" && connectedAt"]], test: attempts, pattern: "cannot see" },
  { name: "follow names an account that is not visible", changes: [[runner, "return yield* Effect.suspend(() => Effect.fromResult(answerTo(view, rows, held)));", "return yield* Effect.suspend(() => (view === undefined ? Effect.fromResult(answerTo(view, rows, held)) : seen(held)));"]], test: assistant, pattern: "answers follow without its name" },
  { name: "a held start names an account that is not visible", changes: [[runner, "            return Effect.fromResult(answerTo(view, rows, held));", "            return view === undefined ? Effect.fromResult(answerTo(view, rows, held)) : seen(held);"]], test: assistant, pattern: "answers each start that it holds without its name" },
  { name: "the names stay in the text of an error", changes: [[runner, "withoutNames(error, hidden.map(({ account }) => account))", "error"]], test: assistant, pattern: "at an account that the assistant may not see" },
  { name: "the record names the person for a sign-in of an assistant", changes: [["apps/engine/src/actions.ts", "yield* activity.recorded(yield* attemptedBy, change", "yield* activity.recorded({ kind: \"owner\", face: null }, change"]], test: assistant, pattern: "stands for the person in the record" },
  { name: "a follow outlasts the stop", changes: [[actions, "Effect.raceFirst(yield* Stopping, Effect.asVoid(withdrawn))", "Effect.raceFirst(Effect.never, Effect.asVoid(withdrawn))"], [actions, "import { Principal, Profiles, stdio, Stopping }", "import { Principal, Profiles, stdio }"]], test: assistant, pattern: "when the engine stops" },
  { name: "a follow outlasts the access of its assistant", changes: [[actions, "Effect.raceFirst(yield* Stopping, Effect.asVoid(withdrawn))", "yield* Stopping"]], test: assistant, pattern: "holds up no client undo" },
  { name: "a failed disconnect leaves its mark", changes: [[runner, "return Effect.tapError(change, () => Effect.sync(() => void (live.givenUp -= 1)));", "return change;"]], test: assistant, pattern: "by the assistant that failed" },
  { name: "a disconnect that fails after the one of the user leaves its mark", changes: [[runner, "Effect.sync(() => void (live.givenUp -= 1))", "Effect.sync(() => void (isOver(live) ? 0 : (live.givenUp -= 1)))"]], test: assistant, pattern: "fails after it" },
  { name: "the rights are read before the look for Chrome, the group", changes: [[runner, "      const chrome = yield* Effect.result(chromeThere);\n      const view = yield* viewed;\n", "      const view = yield* viewed;\n      const chrome = yield* Effect.result(chromeThere);\n"]], test: assistant, pattern: "with desktop control gets GrantDenied and opens no window" },
  { name: "the rights are read before the look for Chrome, the grant", changes: [[runner, "      const chrome = yield* Effect.result(chromeThere);\n      const view = yield* viewed;\n", "      const view = yield* viewed;\n      const chrome = yield* Effect.result(chromeThere);\n"]], test: assistant, pattern: "with the grant gets GrantDenied and opens no window" },
  { name: "the rights are read before the look for Chrome, client undo", changes: [[runner, "      const chrome = yield* Effect.result(chromeThere);\n      const view = yield* viewed;\n", "      const view = yield* viewed;\n      const chrome = yield* Effect.result(chromeThere);\n"]], test: assistant, pattern: "with client undo gets GrantDenied and opens no window" },
  { name: "a follow outlasts desktop control", changes: [[actions, "(current) => !mayConnect(current)", "(current) => current.disconnected === true"]], test: assistant, pattern: "once the user withdrew desktop control" },
  { name: "a Chrome that is missing at the window holds", changes: [[runner, "prepared && state.result.error._tag !== \"BrowserMissing\"", "prepared"]], test: assistant, pattern: "Chrome was missing at the window" },
  { name: "a missing cookie is no sign of a sign-out", changes: [[executor, cookieSign, "error: \"SignedOut\" }"]], test: engine, pattern: "when the cookie of the probe is missing" },
  { name: "a missing cookie marks at once", changes: [[executor, cookieSign, "error: \"SignedOut\", sign: \"signedOut\" }"]], test: engine, pattern: "when the cookie of the probe is missing" },
  { name: "a missing cookie is no sign of a sign-out, with Chrome", changes: [[executor, cookieSign, "error: \"SignedOut\" }"]], test: windows, pattern: "started by an assistant after a call without the cookie" },
  { name: "a site drops out of the list once another one is connected", changes: [[catalog, "? usable() : withoutAccounts()", "? usable() : usable()"]], test: sites, pattern: "the same sites on a device" },
  { name: "the list counts the accounts of a site", changes: [[catalog, "const { usable, withoutAccounts } = yield* Installed;", "const { usable, withoutAccounts, ever } = yield* Installed;\n  const rows = yield* ever;"], [catalog, "integrations: sites.map(({ integration, recipe, logo }) => ({ integration, label: recipe.document.name, logo", "integrations: sites.map(({ integration, recipe, logo }) => ({ integration, label: `${recipe.document.name}${rows.filter((row) => row.integration === integration).length}`, logo"]], test: sites, pattern: "the same sites on a device" },
];

const root = path.resolve(process.argv[2] ?? ".");
const only = process.argv[3] || undefined;
const modes = ["--chrome", "--desktop"];
const mode = modes.find((named) => process.argv.includes(named));
const modeOf = (test: string) => (test.startsWith("./") ? "--chrome" : test.startsWith("apps/desktop/e2e/") ? "--desktop" : undefined);

const run = async ({ test, pattern, env = {} }: Fault) => {
  const command = modeOf(test) === "--desktop" ? ["run", "e2e", "--project", "chromium", "-g", pattern, path.relative("apps/desktop", test)] : ["test", "--timeout", "60000", "-t", pattern, test];
  const child = Bun.spawn([process.execPath, ...command], { cwd: modeOf(test) === "--desktop" ? path.join(root, "apps", "desktop") : root, env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { text: `${stdout}${stderr}`, green: code === 0 && /^ *[1-9]\d* pass(?:ed \(.+\))?$/mu.test(`${stdout}\n${stderr}`), red: code !== 0 && /^(?:\(fail\)| *[1-9]\d* failed$)/mu.test(`${stdout}\n${stderr}`) };
};

const evidence = (text: string) => {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => /^\s*error:/iu.test(line));
  return lines.slice(at, at + 24).filter((line) => /^\s*(?:error:|[-+] |Expected:|Received:)/iu.test(line)).slice(0, 5).map((line) => `         ${line.slice(0, 160)}`).join("\n");
};

const planted = async (fault: Fault) => {
  const kept = new Map<string, string>();
  try {
    for (const [file, before, after] of fault.changes) {
      const at = path.join(root, file);
      const text = readFileSync(at, "utf8");
      if (!kept.has(at)) kept.set(at, text);
      if (text.split(before).length !== 2) throw new Error(`${file} does not hold this text exactly once: ${before}`);
      writeFileSync(at, text.replace(before, () => after));
    }
    return await run(fault);
  } finally {
    for (const [at, text] of kept) writeFileSync(at, text);
  }
};

const chosen = faults.filter(({ name, test }) => modeOf(test) === mode && (only === undefined || only === mode || name.includes(only)));
const elsewhere = ({ systems }: Fault) => systems !== undefined && !systems.includes(process.platform);
let missed = 0;
for (const fault of chosen) {
  if (elsewhere(fault)) {
    console.log(`skip  ${fault.name}, only on ${fault.systems?.join(" and ")}`);
    continue;
  }
  const control = await run(fault);
  const { red, text } = control.green ? await planted(fault) : { red: false, text: control.text };
  if (!red) missed += 1;
  console.log(`${red ? "red  " : "GREEN"} ${fault.name}${control.green ? "" : " (no green control)"}`);
  console.log(evidence(text));
}
console.log(`faults ${chosen.length}, skipped ${chosen.filter(elsewhere).length}, not caught or without a green control ${missed}`);
process.exit(missed === 0 ? 0 : 1);
