const entries = {
  menuTab: { letter: "t", title: "Open Link in New Tab" },
  menuIncognito: { letter: "g", title: "Open Link in Incognito" },
} as const;

const commandFor = (entry: keyof typeof entries) => {
  const { letter, title } = entries[entry];
  if (process.platform === "win32") return ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("${letter}")`];
  if (process.platform === "darwin") return ["osascript", "-e", `tell application "System Events"`, "-e", `keystroke "${title}"`, "-e", "delay 0.5", "-e", "key code 36", "-e", "end tell"];
  return ["xdotool", "key", letter];
};

export const chooseInMenu = async (entry: keyof typeof entries) => {
  await Bun.sleep(1_000);
  const child = Bun.spawn(commandFor(entry), { stdin: "ignore", stdout: "ignore", stderr: "inherit", timeout: 20_000 });
  return (await child.exited) === 0;
};
