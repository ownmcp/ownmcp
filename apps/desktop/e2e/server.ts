export const server = (name: "PREVIEW_PORT" | "RELEASE_PORT", command: string) => {
  const port = process.env[name];
  if (port === undefined) return { command, wait: { stdout: new RegExp(`localhost:(?<${name.toLowerCase()}>\\d+)/`) } };
  const url = `http://localhost:${port}`;
  return { command: `echo "${name} names ${url}, but nothing answers there. Start a preview or unset ${name}." >&2 && exit 1`, url, reuseExistingServer: true };
};
