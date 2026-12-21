const name = "this app";

const title = "App access";

const lead = `${name.charAt(0).toUpperCase()}${name.slice(1)}`;

export const desktopCopy = {
  title,
  subtitle: "Accounts and tools this app can use",
  name,
  lead,
  denied: (tool: string, account: string) => `${lead} is not allowed to run ${tool} on ${account}.`,
  change: `Change in ${title}`,
};
