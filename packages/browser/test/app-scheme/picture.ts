const windowsScript = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$area = [System.Windows.Forms.SystemInformation]::VirtualScreen
$picture = New-Object System.Drawing.Bitmap $area.Width, $area.Height
[System.Drawing.Graphics]::FromImage($picture).CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
$picture.Save($env:PICTURE_FILE, [System.Drawing.Imaging.ImageFormat]::Png)`;

const commandFor = (file: string) => {
  if (process.platform === "win32") return ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", windowsScript];
  return process.platform === "darwin" ? ["screencapture", "-x", file] : ["import", "-window", "root", file];
};

export const takePicture = async (file: string) => {
  try {
    const child = Bun.spawn(commandFor(file), { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { ...process.env, PICTURE_FILE: file }, timeout: 60_000 });
    return (await child.exited) === 0;
  } catch {
    return false;
  }
};
