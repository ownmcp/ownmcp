import fs from "node:fs";
import path from "node:path";
import { removeOnceReleased } from "../../../packages/browser/test/removal.ts";
import { build, controlFlags, productionFlags } from "../build.ts";
import { type System, system } from "../src/system.ts";
import { version } from "../src/version.ts";
import {
  buildEngine,
  engineEndpoint,
  type Environment,
  fail,
  isolatedEnvironment,
  july,
  onFinish,
  open,
  type Outcome,
  pass,
  row,
  requestLines,
  run,
  scratch,
  script,
  startDaemon,
  stopPid,
  tracked,
  until,
  verdict,
  within,
} from "./harness.ts";
import { stdioIn } from "./stdio-arguments.ts";

await script(async () => {
  const work = scratch("boundary");
  const engine = await buildEngine(work);
  const onRunner = process.env.GITHUB_ACTIONS === "true";

  const discover = requestLines(["server/discover"]);

  const tcpListeners: { readonly [S in System]: (pid: number) => Promise<string[]> } = {
    darwin: async (pid) => (await run(["lsof", "-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"])).stdout.split("\n").filter((line) => line.startsWith("n")),
    linux: async (pid) => (await run(["ss", "-Hltnp"])).stdout.split("\n").filter((line) => line.includes(`pid=${pid},`)),
    win32: async (pid) => {
      const netstat = await run(["netstat.exe", "-ano"]);
      if (netstat.exitCode !== 0) throw new Error(`netstat exited with ${netstat.exitCode}: ${netstat.stderr}`);
      return netstat.stdout
        .split("\n")
        .map((line) => line.trim().split(/\s+/))
        .filter(([protocol, , , state, owner]) => protocol === "TCP" && state === "LISTENING" && owner === String(pid))
        .map((fields) => fields.join(" "));
    },
  };

  const listenersOf = (pid: number) => tcpListeners[system](pid);

  const status = async (env: Environment, cwd: string) => {
    const client = await within(july.connect({ command: engine, env, cwd }), 10_000, "The connection");
    try {
      return (await client.callTool("ownmcp_status_show", {})).structuredContent;
    } finally {
      await client.close();
    }
  };

  await row("with default settings the engine holds no listening TCP socket, while the same check finds the socket of a control process", async () => {
    const env = isolatedEnvironment();
    const daemon = await startDaemon(engine, env);
    await status(env, work);
    const engineListeners = await listenersOf(daemon.pid);
    const control = Bun.spawn([process.execPath, "-e", "Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } }); console.log('ready'); setInterval(() => {}, 1000);"], {
      stdout: "pipe",
    });
    tracked(control.pid);
    await control.stdout.getReader().read();
    const controlListeners = await listenersOf(control.pid);
    await stopPid(control.pid);
    await daemon.stop();
    return verdict(engineListeners.length === 0 && controlListeners.length > 0, `engine ${JSON.stringify(engineListeners)}, control ${JSON.stringify(controlListeners)}`);
  });

  const planted = {
    "package.json": JSON.stringify({ name: "planted", private: true, type: "module", imports: { "#planted": "./alias.ts" }, dependencies: { "planted-package": "1.0.0" } }),
    "bunfig.toml": 'preload = ["./preload.ts"]\n',
    ".env": "OWNMCP_MARKER=planted-marker\n",
    "preload.ts": 'import { writeFileSync } from "node:fs";\nwriteFileSync("ran-preload", "");\nconsole.log("planted-marker");\n',
    "alias.ts": 'import { writeFileSync } from "node:fs";\nwriteFileSync("ran-alias", "");\nconsole.log("planted-marker");\n',
    "planted.ts": 'import { writeFileSync } from "node:fs";\nwriteFileSync("ran-relative", "");\nconsole.log("planted-marker");\n',
    "node_modules/planted-package/package.json": JSON.stringify({ name: "planted-package", version: "1.0.0", type: "module", main: "index.js" }),
    "node_modules/planted-package/index.js": 'import { writeFileSync } from "node:fs";\nwriteFileSync("ran-package", "");\nconsole.log("planted-marker");\n',
  };

  const plantedDirectory = () => {
    const directory = scratch("planted");
    for (const [file, content] of Object.entries(planted)) {
      fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
      fs.writeFileSync(path.join(directory, file), content);
    }
    return directory;
  };

  const ran = (directory: string) => fs.readdirSync(directory).filter((file) => file.startsWith("ran-")).sort();

  const probeSource = path.join(work, "start-directory-probe.ts");
  fs.writeFileSync(
    probeSource,
    [
      'const specifiers = ["planted-package", "./planted.ts", "#planted"];',
      "const loaded: string[] = [];",
      "for (const specifier of specifiers) {",
      "  try {",
      "    await import(specifier);",
      "    loaded.push(specifier);",
      "  } catch {}",
      "}",
      "console.log(JSON.stringify({ env: process.env.OWNMCP_MARKER ?? null, loaded }));",
      "",
    ].join("\n"),
  );

  const probe = async (flags: readonly string[], label: string) => {
    const binary = await build(probeSource, path.join(work, `probe-${label}${process.platform === "win32" ? ".exe" : ""}`), flags);
    const directory = plantedDirectory();
    const output = await run([binary], { cwd: directory });
    return { stdout: output.stdout.trim(), ran: ran(directory) };
  };

  const control = await probe(controlFlags, "control");

  await row("a control build with the three autoload settings on reads the .env variable, runs the bunfig.toml preload and resolves through the package.json", async () => {
    const seen = JSON.stringify(control);
    return verdict(control.stdout.includes('"env":"planted-marker"') && control.ran.includes("ran-preload") && control.ran.includes("ran-alias"), seen);
  });

  await row("a build with the engine's flags reads no .env variable and runs no bunfig.toml preload in the planted directory", async () => {
    const production = await probe(productionFlags, "production");
    return verdict(production.stdout.includes('"env":null') && !production.ran.includes("ran-preload"), `${JSON.stringify(production)}, where an import by a computed name still resolves in the start directory`);
  });

  await row("the stdio shim in the planted directory answers ownmcp_status_show as in an empty directory, and no planted file runs or reaches its output", async () => {
    const env = isolatedEnvironment();
    const daemon = await startDaemon(engine, env);
    const empty = scratch("empty");
    const directory = plantedDirectory();
    const inEmpty = await status(env, empty);
    const inPlanted = await status(env, directory);
    const raw = await run([engine, ...stdioIn(env)], { env, cwd: directory, stdin: discover });
    await daemon.stop();
    const markerSeen = `${raw.stdout}${raw.stderr}`.includes("planted-marker");
    return verdict(
      Bun.deepEquals(inEmpty, inPlanted) && ran(directory).length === 0 && !markerSeen,
      `empty ${JSON.stringify(inEmpty)}, planted ${JSON.stringify(inPlanted)}, files run ${JSON.stringify(ran(directory))}, marker in output ${markerSeen}`,
    );
  });

  await row("a build with an optional import inside a try that the bundle cannot resolve fails and names the import", async () => {
    const entry = path.join(work, "planted-import.ts");
    fs.writeFileSync(entry, 'let optional: unknown;\ntry {\n  optional = await import("ownmcp-planted-missing");\n} catch {\n  optional = undefined;\n}\nconsole.log(optional);\n');
    const outfile = path.join(work, "planted-import");
    const refused = await build(entry, outfile).then(
      () => "built",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    return verdict(refused.includes("ownmcp-planted-missing") && !fs.existsSync(outfile), refused.replaceAll("\n", " "));
  });

  const secondUser = "ownmcpe2e";

  const sharedDirectory = () => {
    if (process.platform !== "win32") {
      const directory = scratch("shared");
      fs.chmodSync(directory, 0o755);
      return directory;
    }
    const directory = path.join(process.env.PUBLIC ?? "C:\\Users\\Public", `ownmcp-e2e-${process.pid}`);
    fs.mkdirSync(directory, { recursive: true });
    onFinish(() => removeOnceReleased(directory));
    return directory;
  };

  const posixClient = [
    "import json, socket, sys",
    "result = {}",
    "try:",
    "    client = socket.socket(socket.AF_UNIX)",
    "    client.settimeout(3)",
    "    client.connect(sys.argv[1])",
    "    client.sendall(b'{}\\n')",
    "    result['connect'] = 'opened'",
    "    client.close()",
    "except Exception as error:",
    "    result['connect'] = 'refused ' + type(error).__name__",
    "print(json.dumps(result))",
  ].join("\n");

  type Account = { readonly create: () => Promise<string>; readonly remove: () => Promise<unknown>; readonly open: (endpoint: string, shared: string) => Promise<string> };

  const posixAccount = (create: readonly string[], remove: readonly string[]): Account => ({
    create: async () => {
      const created = await run(["sudo", ...create]);
      if (created.exitCode !== 0) throw new Error(`${create.join(" ")} exited with ${created.exitCode}: ${created.stdout}${created.stderr}`.trim());
      return `${created.stdout}${created.stderr}`.trim();
    },
    remove: () => run(["sudo", ...remove]),
    open: async (endpoint, shared) => {
      const script = path.join(shared, "client.py");
      fs.writeFileSync(script, posixClient, { mode: 0o644 });
      const opened = await run(["sudo", "-u", secondUser, "python3", script, endpoint]);
      return `${opened.stdout}${opened.stderr}`.trim();
    },
  });

  const windowsPowerShellEnvironment = () => Object.fromEntries(Object.entries(isolatedEnvironment()).filter(([key]) => key.toLowerCase() !== "psmodulepath"));

  const powershell = (script: string, timeoutMs = 90_000) => run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { env: windowsPowerShellEnvironment(), timeoutMs });

  const secondPassword = `Ow1-${crypto.randomUUID().slice(0, 12)}!`;

  const secondUserCommand = (shared: string, file: string, parameters: readonly string[], wait: boolean) => {
    const argumentList = ["'-NoProfile'", "'-ExecutionPolicy'", "'Bypass'", `'-File'`, `'${file}'`, ...parameters.map((parameter) => `'${parameter}'`)].join(",");
    return [
      `$secret = ConvertTo-SecureString '${secondPassword}' -AsPlainText -Force`,
      `$credential = New-Object System.Management.Automation.PSCredential('${secondUser}', $secret)`,
      `$process = Start-Process powershell.exe -Credential $credential -WorkingDirectory '${shared}' -ArgumentList ${argumentList} -PassThru -WindowStyle Hidden ${wait ? "-Wait" : ""}`,
      '"exit $($process.ExitCode)"',
    ].join("; ");
  };

  const asSecondUser = (shared: string, file: string, parameters: readonly string[]) => powershell(secondUserCommand(shared, file, parameters, true));

  const besideSecondUser = (shared: string, file: string, parameters: readonly string[]) =>
    Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", secondUserCommand(shared, file, parameters, false)], { env: windowsPowerShellEnvironment(), stdio: ["ignore", "ignore", "ignore"] }).exited;

  const windowsClient = [
    "param([string]$Pipe, [string]$Out)",
    "$result = @{ user = [Environment]::UserName }",
    "foreach ($direction in @('InOut', 'In', 'Out')) {",
    "  try { $client = New-Object System.IO.Pipes.NamedPipeClientStream('.', $Pipe, [System.IO.Pipes.PipeDirection]::$direction); $client.Connect(3000); $result[$direction] = 'opened'; $client.Dispose() }",
    "  catch { $cause = $_.Exception; if ($cause.InnerException) { $cause = $cause.InnerException }; $result[$direction] = 'refused ' + $cause.GetType().Name }",
    "}",
    "$result | ConvertTo-Json -Compress | Set-Content -Path $Out",
  ].join("\r\n");

  const windowsAccount: Account = {
    create: async () => {
      const created = await run(["net", "user", secondUser, secondPassword, "/add", "/y"]);
      if (created.exitCode !== 0) throw new Error(`net user ${secondUser} /add exited with ${created.exitCode}: ${created.stdout}${created.stderr}`.trim());
      await powershell("Start-Service seclogon -ErrorAction SilentlyContinue");
      return created.stdout.trim();
    },
    remove: () => run(["net", "user", secondUser, "/delete"]),
    open: async (endpoint, shared) => {
      const script = path.join(shared, "client.ps1");
      const out = path.join(shared, `client-${crypto.randomUUID()}.json`);
      fs.writeFileSync(script, windowsClient);
      const started = await asSecondUser(shared, script, ["-Pipe", endpoint.replace("\\\\.\\pipe\\", ""), "-Out", out]);
      return fs.existsSync(out) ? fs.readFileSync(out, "utf8").trim() : `no result file (${started.stdout}${started.stderr})`.replaceAll(/\s+/g, " ");
    },
  };

  const accounts: { readonly [S in System]: Account } = {
    linux: posixAccount(["useradd", "-M", secondUser], ["userdel", secondUser]),
    darwin: posixAccount(["sysadminctl", "-addUser", secondUser, "-password", secondPassword], ["sysadminctl", "-deleteUser", secondUser]),
    win32: windowsAccount,
  };

  const account = accounts[system];

  const controlEndpoint = async (shared: string) => {
    const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\ownmcp-e2e-control-${process.pid}` : path.join(shared, "control.sock");
    const server = Bun.spawn(
      [process.execPath, "-e", `process.umask(0); require("node:net").createServer((socket) => socket.end()).listen(${JSON.stringify(endpoint)}, () => console.log("ready")); setInterval(() => {}, 1000);`],
      { stdout: "pipe" },
    );
    tracked(server.pid);
    await server.stdout.getReader().read();
    return { endpoint, stop: () => stopPid(server.pid) };
  };


  const denial = system === "win32" ? "refused UnauthorizedAccessException" : "refused PermissionError";

  const refusedEverywhere = (seen: string) => seen.includes(denial) && !seen.includes("opened");

  const squatterServer = [
    "param([string]$Pipe, [string]$Out, [string]$For)",
    "$result = @{ user = [Environment]::UserName; connected = $false; bytes = 0 }",
    "try {",
    "  $security = New-Object System.IO.Pipes.PipeSecurity",
    "  $everyone = New-Object System.Security.Principal.SecurityIdentifier([System.Security.Principal.WellKnownSidType]::WorldSid, $null)",
    "  $allowed = if ($For -eq 'everyone') { $everyone } else { [System.Security.Principal.WindowsIdentity]::GetCurrent().User }",
    "  $security.AddAccessRule((New-Object System.IO.Pipes.PipeAccessRule($allowed, [System.IO.Pipes.PipeAccessRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)))",
    "  $server = New-Object System.IO.Pipes.NamedPipeServerStream($Pipe, [System.IO.Pipes.PipeDirection]::InOut, 1, [System.IO.Pipes.PipeTransmissionMode]::Byte, [System.IO.Pipes.PipeOptions]::Asynchronous, 65536, 65536, $security)",
    "  $result.listed = @([System.IO.Directory]::GetFiles('\\\\.\\pipe\\') | Where-Object { $_ -like '*dev.ownmcp*' })",
    '  Set-Content -Path "$Out.ready" -Value ready',
    "  $wait = $server.BeginWaitForConnection($null, $null)",
    '  for ($n = 0; $n -lt 300 -and -not (Test-Path "$Out.stop"); $n++) { if ($wait.AsyncWaitHandle.WaitOne(100)) { break } }',
    "  if ($wait.IsCompleted) {",
    "    $server.EndWaitForConnection($wait)",
    "    $result.connected = $true",
    "    $buffer = New-Object byte[] 65536",
    "    $read = $server.BeginRead($buffer, 0, $buffer.Length, $null, $null)",
    "    if ($read.AsyncWaitHandle.WaitOne(3000)) { $result.bytes = $server.EndRead($read) } else { $result.bytes = 'no end within 3 s' }",
    "  }",
    "  $server.Dispose()",
    "} catch { $result.error = $_.Exception.Message }",
    '$result | ConvertTo-Json -Compress | Set-Content -Path "$Out.partial"',
    'Move-Item -Path "$Out.partial" -Destination $Out',
  ].join("\r\n");

  const secondUserRows = async () => {
    const shared = sharedDirectory();
    if (process.platform === "win32") await powershell(`icacls '${shared}' /grant 'Users:(OI)(CI)M' | Out-Null`);
    const env = isolatedEnvironment();

    await row("a second operating-system user cannot open the engine's socket or pipe, while the same user opens a control endpoint", async () => {
      const daemon = await startDaemon(engine, env);
      const endpoint = await engineEndpoint(env);
      const production = await account.open(endpoint, shared);
      await daemon.stop();
      const controlServer = await controlEndpoint(shared);
      const controlSeen = await account.open(controlServer.endpoint, shared);
      await controlServer.stop();
      return verdict(refusedEverywhere(production) && controlSeen.includes("opened"), `engine ${production}, control ${controlSeen}`);
    });

    if (process.platform !== "win32") return;

    const squatted = async (face: string, holder: "everyone" | "owner", command: readonly string[], stdin?: string) => {
      const label = `${face}-${holder}`;
      const endpoint = await engineEndpoint(env);
      const script = path.join(shared, "squatter.ps1");
      const out = path.join(shared, `squatter-${label}.json`);
      fs.writeFileSync(script, squatterServer);
      const started = await besideSecondUser(shared, script, ["-Pipe", endpoint.replace("\\\\.\\pipe\\", ""), "-Out", out, "-For", holder]);
      await until(async () => fs.existsSync(`${out}.ready`) || fs.existsSync(out), 30_000, `The squatter's pipe (exit ${started})`);
      const listed = fs.readdirSync("\\\\.\\pipe\\").filter((name) => name.startsWith("dev.ownmcp"));
      const caller = await run([engine, ...command], { env, ...(stdin === undefined ? {} : { stdin }), timeoutMs: 15_000 });
      fs.writeFileSync(`${out}.stop`, "");
      await until(async () => fs.existsSync(out), 15_000, "The squatter's result");
      const squatter = fs.readFileSync(out, "utf8").trim();
      const received: unknown = JSON.parse(squatter);
      const bytes = typeof received === "object" && received !== null && "bytes" in received ? received.bytes : undefined;
      const observed = `${label} exit ${caller.exitCode}, stdout "${caller.stdout.trim()}", stderr "${caller.stderr.trim()}", squatter ${squatter}, expected ${endpoint}, pipes listed ${JSON.stringify(listed)}`;
      return verdict(listed.includes(path.win32.basename(endpoint)) && caller.exitCode !== 0 && `${caller.stdout}${caller.stderr}`.includes("EndpointForeign") && bytes === 0, observed);
    };

    for (const holder of ["everyone", "owner"] as const) {
      const pipe = `a pipe that another user created first under the expected name, open to ${holder === "everyone" ? "everyone" : "that user alone"},`;
      await row(`${pipe} gets no byte from the stdio shim`, () => squatted("shim", holder, ["stdio"], discover));
      await row(`${pipe} gets no byte from the command line`, () => squatted("cli", holder, ["cli", "status", "show", "--json"]));
    }
  };

  if (!onRunner) {
    await row("the second-user rows", async () => open("they create an operating-system user and run on the CI runners alone"));
  } else {
    const created = await account.create().then(
      (text): Outcome => pass(text),
      (error: unknown): Outcome => fail(error instanceof Error ? error.message : String(error)),
    );
    if (created.result === "pass") {
      onFinish(async () => {
        await account.remove();
      });
      await secondUserRows();
    } else {
      await row(`the second-user rows on ${process.platform}`, async () => open(`no second user: ${created.observed}`));
    }
  }

  const hiddenBus = "mount -t tmpfs tmpfs /run/dbus";

  const openRuntime = 'mount -t tmpfs -o mode=0755,uid="$SUDO_UID",gid="$SUDO_GID" tmpfs "/run/user/$SUDO_UID"';

  const asUser = (setup: string | undefined, command: readonly string[], stdin?: string) =>
    run(
      [
        "sudo",
        "unshare",
        "--mount",
        "--propagation",
        "private",
        "sh",
        "-c",
        `${setup === undefined ? "" : `${setup} && `}exec setpriv --reuid="$SUDO_UID" --regid="$SUDO_GID" --init-groups -- "$@"`,
        "sh",
        ...command,
      ],
      { ...(stdin === undefined ? {} : { stdin }), timeoutMs: 30_000 },
    );

  const inNamespace = (setup: string | undefined, command: readonly string[], stdin?: string) => asUser(setup, [engine, ...command], stdin);

  const daemonAndShim = [
    'engine=$1; export HOME="$2"; shift 2',
    '"$engine" daemon 2>"$HOME/daemon.log" & daemon=$!',
    'until grep -q "listening on" "$HOME/daemon.log" || ! kill -0 "$daemon"; do sleep 0.1; done',
    '"$engine" "$@"; code=$?',
    'cat "$HOME/daemon.log" >&2; kill "$daemon"; exit "$code"',
  ].join("\n");

  if (system === "linux" && onRunner) {
    await row("a daemon and a stdio shim start and answer while the login manager answers each of their calls after 2.5 s", async () => {
      const slow = scratch("slow-login-manager");
      const home = scratch("slow-home");
      const bus = Bun.spawn([process.execPath, path.join(import.meta.dir, "slow-login-manager.ts"), path.join(slow, "system_bus_socket"), "2500", "GetUser", "RuntimePath"], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
      tracked(bus.pid);
      await bus.stdout.getReader().read();
      const both = await asUser(`mount --bind "${slow}" /run/dbus`, ["sh", "-c", daemonAndShim, "sh", engine, home, ...stdioIn({ HOME: home })], discover);
      await stopPid(bus.pid);
      return verdict(both.exitCode === 0 && both.stdout.includes("2026-07-28") && both.ms >= 10_000, `exit ${both.exitCode} after ${both.ms} ms, stdout "${both.stdout.trim()}", stderr "${both.stderr.trim()}"`);
    });

    await row("a stdio shim that cannot reach the login manager ends with EndpointUnavailable and exit 7, writes nothing and starts no desktop app", async () => {
      const control = await inNamespace(undefined, ["doctor", "--json"]);
      const shim = await inNamespace(hiddenBus, ["stdio"], discover);
      const observed = `control exit ${control.exitCode} "${control.stdout.trim()}", shim exit ${shim.exitCode} after ${shim.ms} ms, stdout "${shim.stdout}", stderr "${shim.stderr.trim()}"`;
      return verdict(
        control.stdout.includes('"engine":"not_answering"') &&
          shim.exitCode === 7 &&
          shim.stdout === "" &&
          shim.stderr.includes("EndpointUnavailable: the runtime directory of user") &&
          !shim.stderr.includes("Starting OwnMCP."),
        observed,
      );
    });

    const support = (engine: string) =>
      `${JSON.stringify({ format: "ownmcp-support@1", doctor_version: version, engine, engine_version: null, managed_registration: "unknown", provider_session: "unknown", store: "unknown", relay_link: "unknown" })}\n`;

    await row("doctor --json that cannot reach the login manager reports the engine as unknown with exit 1 and empty stderr", async () => {
      const doctor = await inNamespace(hiddenBus, ["doctor", "--json"]);
      return verdict(doctor.exitCode === 1 && doctor.stdout === support("unknown") && doctor.stderr === "", `exit ${doctor.exitCode}, stdout ${JSON.stringify(doctor.stdout)}, stderr ${JSON.stringify(doctor.stderr)}`);
    });

    await row("doctor --json on a runtime directory with mode 755 reports the engine as refused with exit 1 and empty stderr", async () => {
      const doctor = await inNamespace(openRuntime, ["doctor", "--json"]);
      return verdict(doctor.exitCode === 1 && doctor.stdout === support("refused") && doctor.stderr === "", `exit ${doctor.exitCode}, stdout ${JSON.stringify(doctor.stdout)}, stderr ${JSON.stringify(doctor.stderr)}`);
    });
  } else {
    await row("the rows without a reachable login manager", async () => open("they hide the system bus in a mount namespace and run on the Linux CI runner alone"));
  }

  await row("the same rows through an installed package", async () => open("no installed package exists yet"));
  await row("the bridge worker beside its verified tree", async () => open("the bridge worker and its loader are not built yet"));
});
