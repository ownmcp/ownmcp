const output = (command: readonly string[]) => {
  const result = Bun.spawnSync([...command], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} exited ${result.exitCode}: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
};

const field = (text: string, name: string) => text.match(new RegExp(`^\\s*${name}:\\s*(\\S+)`, "mu"))?.[1];

const linux = () => {
  const routes = JSON.parse(output(["ip", "-j", "route", "show", "default"])) as readonly { gateway?: string; dev?: string }[];
  const route = routes.find((candidate) => candidate.gateway !== undefined && candidate.dev !== undefined);
  if (route?.gateway === undefined || route.dev === undefined) return "no default route";
  const neighbours = JSON.parse(output(["ip", "-j", "neigh", "show", "to", route.gateway, "dev", route.dev])) as readonly { lladdr?: string }[];
  return `${route.dev}/${route.gateway}/${neighbours[0]?.lladdr ?? "no link address"}`;
};

const darwin = () => {
  const route = output(["route", "-n", "get", "default"]);
  const [gateway, device] = [field(route, "gateway"), field(route, "interface")];
  if (gateway === undefined || device === undefined) return "no default route";
  const mac = output(["arp", "-n", gateway]).match(/ at ([0-9a-f:]+) /iu)?.[1];
  return `${device}/${gateway}/${mac ?? "no link address"}`;
};

const windows = () => {
  const script =
    "$r = Get-NetRoute -DestinationPrefix 0.0.0.0/0 | Sort-Object RouteMetric | Select-Object -First 1; " +
    "$n = Get-NetNeighbor -IPAddress $r.NextHop -ErrorAction SilentlyContinue | Select-Object -First 1; " +
    "$p = Get-NetConnectionProfile -InterfaceIndex $r.ifIndex -ErrorAction SilentlyContinue | Select-Object -First 1; " +
    '"$($r.ifIndex)/$($r.NextHop)/$($n.LinkLayerAddress)/$($p.Name)"';
  return output(["powershell.exe", "-NoProfile", "-Command", script]).trim();
};

export const networkIdentity = () => (process.platform === "linux" ? linux() : process.platform === "darwin" ? darwin() : windows());
