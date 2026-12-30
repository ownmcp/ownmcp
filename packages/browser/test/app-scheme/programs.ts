import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import path from "node:path";

export const schemes = ["ownmcpprobe", "ownmcpother"] as const;

export type Scheme = (typeof schemes)[number];

export type Removed = { readonly gone: boolean; readonly shownBy: ReadonlyArray<string> };

export type Programs = {
  readonly environment: Readonly<Record<string, string>>;
  readonly open: (address: string) => Promise<number>;
  readonly lines: () => ReadonlyArray<string>;
  readonly remove: () => Promise<Removed>;
};

const ran = async (command: ReadonlyArray<string>, environment: Readonly<Record<string, string>> = {}) => {
  const child = Bun.spawn([...command], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...environment }, timeout: 120_000 });
  const [out, err, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { code, out: out.trim(), err: err.trim() };
};

const needed = async (command: ReadonlyArray<string>) => {
  const { code, err } = await ran(command);
  if (code !== 0) throw new Error(`${command[0]} ended with ${code}: ${err}`);
};

const linesIn = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line !== "") : []);

const onLinux = async (directory: string, starts: string): Promise<Programs> => {
  const data = path.join(directory, "data");
  const applications = path.join(data, "applications");
  mkdirSync(applications, { recursive: true });
  for (const scheme of schemes) {
    const program = path.join(directory, scheme);
    writeFileSync(program, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${starts}'\n`);
    chmodSync(program, 0o755);
    writeFileSync(path.join(applications, `${scheme}.desktop`), `[Desktop Entry]\nType=Application\nName=${scheme}\nExec=${program} %u\nNoDisplay=true\nMimeType=x-scheme-handler/${scheme};\n`);
  }
  writeFileSync(path.join(applications, "mimeapps.list"), `[Default Applications]\n${schemes.map((scheme) => `x-scheme-handler/${scheme}=${scheme}.desktop\n`).join("")}`);
  const environment = { XDG_DATA_HOME: data };
  return {
    environment,
    open: async (address) => (await ran(["xdg-open", address], environment)).code,
    lines: () => linesIn(starts),
    remove: async () => {
      rmSync(data, { recursive: true, force: true });
      for (const scheme of schemes) rmSync(path.join(directory, scheme), { force: true });
      const asked = await Promise.all(schemes.map(async (scheme) => [scheme, (await ran(["xdg-mime", "query", "default", `x-scheme-handler/${scheme}`], environment)).out] as const));
      return { gone: !existsSync(data) && asked.every(([, handler]) => handler === ""), shownBy: asked.map(([scheme, handler]) => `xdg-mime query default x-scheme-handler/${scheme}: ${handler || "no program"}`) };
    },
  };
};

const onWindows = async (directory: string, starts: string): Promise<Programs> => {
  const source = path.join(directory, "program.ts");
  const program = path.join(directory, "program.exe");
  writeFileSync(source, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(starts)}, process.argv.slice(2).join(" ") + "\\n");\n`);
  await needed([process.execPath, "build", "--compile", source, "--outfile", program]);
  const keyOf = (scheme: Scheme) => `HKCU\\Software\\Classes\\${scheme}`;
  for (const scheme of schemes) {
    await needed(["reg.exe", "add", keyOf(scheme), "/ve", "/d", `URL:${scheme}`, "/f"]);
    await needed(["reg.exe", "add", keyOf(scheme), "/v", "URL Protocol", "/d", "", "/f"]);
    await needed(["reg.exe", "add", `${keyOf(scheme)}\\shell\\open\\command`, "/ve", "/d", `"${program}" "%1"`, "/f"]);
  }
  return {
    environment: {},
    open: async (address) => (await ran(["rundll32.exe", "url.dll,FileProtocolHandler", address])).code,
    lines: () => linesIn(starts),
    remove: async () => {
      for (const scheme of schemes) await ran(["reg.exe", "delete", keyOf(scheme), "/f"]);
      const asked = await Promise.all(schemes.map(async (scheme) => [scheme, (await ran(["reg.exe", "query", keyOf(scheme)])).code] as const));
      return { gone: asked.every(([, code]) => code !== 0), shownBy: asked.map(([scheme, code]) => `reg query ${keyOf(scheme)}: exit ${code}`) };
    },
  };
};

const launchServices = "/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister";

const onMac = async (directory: string, starts: string): Promise<Programs> => {
  const appOf = (scheme: Scheme) => path.join(directory, `${scheme}.app`);
  for (const scheme of schemes) {
    const app = appOf(scheme);
    const list = path.join(app, "Contents", "Info.plist");
    await needed(["osacompile", "-o", app, "-e", "on open location address", "-e", `do shell script "printf '%s\\\\n' " & quoted form of address & " >> '${starts}'"`, "-e", "end open location"]);
    await needed(["plutil", "-replace", "CFBundleIdentifier", "-string", `page.invented.${scheme}`, list]);
    await needed(["plutil", "-replace", "CFBundleURLTypes", "-json", JSON.stringify([{ CFBundleURLName: scheme, CFBundleURLSchemes: [scheme] }]), list]);
    await needed(["plutil", "-replace", "LSUIElement", "-bool", "YES", list]);
    await needed(["codesign", "--force", "--deep", "--sign", "-", app]);
    await needed([launchServices, "-f", app]);
  }
  return {
    environment: {},
    open: async (address) => (await ran(["open", address])).code,
    lines: () => linesIn(starts),
    remove: async () => {
      for (const scheme of schemes) {
        await ran([launchServices, "-u", appOf(scheme)]);
        rmSync(appOf(scheme), { recursive: true, force: true });
      }
      const asked = [];
      for (const scheme of schemes) asked.push([scheme, await ran(["open", `${scheme}://gone`])] as const);
      return { gone: asked.every(([, { code }]) => code !== 0), shownBy: asked.map(([scheme, { code, err }]) => `open ${scheme}://gone: exit ${code}, ${err.replace(/\s+/g, " ")}`) };
    },
  };
};

export const register = (directory: string): Promise<Programs> => {
  mkdirSync(directory, { recursive: true });
  const starts = path.join(directory, "starts.txt");
  if (process.platform === "win32") return onWindows(directory, starts);
  return process.platform === "darwin" ? onMac(directory, starts) : onLinux(directory, starts);
};

export const systemName = () => `${process.platform} ${process.arch} ${release()}`;
