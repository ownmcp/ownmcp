import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { type CredentialRef, credentialId, Credentials } from "../credential.ts";
import { layerWindows, removed, win32 } from "../credential-windows.ts";

const ref: CredentialRef = { purpose: "mirror", account: `s4u-${process.pid}`, generation: "g1" };

const lookupOf = (account: string) => Effect.runPromise(Effect.flatMap(Credentials, (credentials) => credentials.lookup({ ...ref, account })).pipe(Effect.provide(layerWindows())));

const powershell = (script: string) => {
  const ran = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { stdout: "pipe", stderr: "pipe" });
  return { exitCode: ran.exitCode, output: `${ran.stdout.toString()}${ran.stderr.toString()}`.trim() };
};

const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;

if (Bun.argv[2] === "--lookup") {
  const [, , , out = "", account = ""] = Bun.argv;
  writeFileSync(out, JSON.stringify(await lookupOf(account)));
  process.exit(0);
}

const created = await Effect.runPromise(Effect.flatMap(Credentials, (credentials) => credentials.create(ref, crypto.getRandomValues(new Uint8Array(32)))).pipe(Effect.provide(layerWindows())));
const out = path.join(tmpdir(), `ownmcp-s4u-${process.pid}.json`);
const task = `ownmcp-s4u-${process.pid}`;
const action = `New-ScheduledTaskAction -Execute ${quoted(process.execPath)} -Argument ${quoted(`"${import.meta.path}" --lookup "${out}" ${ref.account}`)} -WorkingDirectory ${quoted(process.cwd())}`;
const principal = `New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType S4U -RunLevel Limited`;
const registered = powershell(`$ErrorActionPreference = 'Stop'; Register-ScheduledTask -TaskName ${quoted(task)} -Action (${action}) -Principal (${principal}) -Force | Out-Null; Start-ScheduledTask -TaskName ${quoted(task)}`);
try {
  if (registered.exitCode !== 0) {
    console.log(`OPEN logon set: the S4U task did not register or start: ${registered.output}`);
    process.exit(0);
  }
  for (const end = Date.now() + 60_000; Date.now() < end && !existsSync(out); ) await Bun.sleep(250);
  const seen = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : undefined;
  const passed = created._tag === "Found" && seen?._tag === "Unavailable" && seen.cause === "LogonSetAbsent";
  console.log(`${passed ? "PASS" : "FAIL"} logon set: the runner user created the credential (${created._tag}), and the S4U task read ${JSON.stringify(seen ?? "nothing within 60 s")}`);
  process.exit(passed ? 0 : 1);
} finally {
  powershell(`Unregister-ScheduledTask -TaskName ${quoted(task)} -Confirm:$false`);
  removed(win32(), credentialId(ref));
}
