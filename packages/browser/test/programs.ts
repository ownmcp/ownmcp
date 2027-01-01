import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { probeScheme } from "../../../fixtures/site/school.ts";

export type Program = {
  readonly environment: Readonly<Record<string, string>>;
  readonly starts: (mark: string) => number;
  readonly remove: () => Promise<void>;
};

const ran = async (command: ReadonlyArray<string>) => {
  const child = Bun.spawn([...command], { stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 120_000 });
  const [failure, code] = await Promise.all([child.stderr.text(), child.exited]);
  if (code !== 0) throw new Error(`${command[0]} ended with ${code}: ${failure.trim()}`);
};

const startsIn = (file: string) => (mark: string) => (existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/u).filter((line) => line.includes(mark)).length : 0);

const onLinux = async (directory: string, starts: string): Promise<Program> => {
  const applications = path.join(directory, "data", "applications");
  const program = path.join(directory, probeScheme);
  mkdirSync(applications, { recursive: true });
  writeFileSync(program, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${starts}'\n`);
  chmodSync(program, 0o755);
  writeFileSync(path.join(applications, `${probeScheme}.desktop`), `[Desktop Entry]\nType=Application\nName=${probeScheme}\nExec=${program} %u\nNoDisplay=true\nMimeType=x-scheme-handler/${probeScheme};\n`);
  writeFileSync(path.join(applications, "mimeapps.list"), `[Default Applications]\nx-scheme-handler/${probeScheme}=${probeScheme}.desktop\n`);
  return { environment: { XDG_DATA_HOME: path.join(directory, "data") }, starts: startsIn(starts), remove: async () => undefined };
};

const onWindows = async (directory: string, starts: string): Promise<Program> => {
  const source = path.join(directory, "program.ts");
  const program = path.join(directory, "program.exe");
  const key = `HKCU\\Software\\Classes\\${probeScheme}`;
  writeFileSync(source, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(starts)}, process.argv.slice(2).join(" ") + "\\n");\n`);
  await ran([process.execPath, "build", "--compile", source, "--outfile", program]);
  await ran(["reg.exe", "add", key, "/ve", "/d", `URL:${probeScheme}`, "/f"]);
  await ran(["reg.exe", "add", key, "/v", "URL Protocol", "/d", "", "/f"]);
  await ran(["reg.exe", "add", `${key}\\shell\\open\\command`, "/ve", "/d", `"${program}" "%1"`, "/f"]);
  return { environment: {}, starts: startsIn(starts), remove: () => ran(["reg.exe", "delete", key, "/f"]) };
};

const launchServices = "/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister";

const placeThatMacOSTakesProgramsFrom = () => {
  const applications = path.join(homedir(), "Applications");
  mkdirSync(applications, { recursive: true });
  return mkdtempSync(path.join(applications, "ownmcp-programs-"));
};

const onMac = async (starts: string): Promise<Program> => {
  const place = placeThatMacOSTakesProgramsFrom();
  const app = path.join(place, `${probeScheme}.app`);
  const list = path.join(app, "Contents", "Info.plist");
  const remove = async () => {
    try {
      if (existsSync(app)) await ran([launchServices, "-u", app]);
      await ran(["pkill", "-f", app]).catch(() => undefined);
    } finally {
      rmSync(place, { recursive: true, force: true });
    }
  };
  const startsOf = startsIn(starts);
  try {
    const staysOpen = "-s";
    await ran(["osacompile", staysOpen, "-o", app, "-e", "on open location theLink", "-e", `do shell script "printf '%s\\\\n' " & quoted form of theLink & " >> '${starts}'"`, "-e", "end open location"]);
    await ran(["plutil", "-replace", "CFBundleIdentifier", "-string", `page.invented.${probeScheme}`, list]);
    await ran(["plutil", "-replace", "CFBundleURLTypes", "-json", JSON.stringify([{ CFBundleURLName: probeScheme, CFBundleURLSchemes: [probeScheme] }]), list]);
    await ran(["plutil", "-replace", "LSUIElement", "-bool", "YES", list]);
    await ran(["codesign", "--force", "--deep", "--sign", "-", app]);
    await ran([launchServices, "-f", app]);
    await ran(["open", `${probeScheme}://registered`]);
    for (const deadline = Date.now() + 30_000; startsOf("registered") === 0; await Bun.sleep(100)) if (Date.now() > deadline) throw new Error("macOS never started the invented program");
  } catch (failure) {
    await remove().catch(() => undefined);
    throw failure;
  }
  return { environment: {}, starts: startsOf, remove };
};

export const registered = (directory: string): Promise<Program> => {
  const starts = path.join(directory, "starts.txt");
  if (process.platform === "win32") return onWindows(directory, starts);
  return process.platform === "darwin" ? onMac(starts) : onLinux(directory, starts);
};
