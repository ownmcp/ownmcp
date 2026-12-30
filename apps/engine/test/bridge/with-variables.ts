const [variables = "{}", ...command] = process.argv.slice(2);
const child = Bun.spawn(command, { env: { ...process.env, ...JSON.parse(variables) }, stdio: ["inherit", "inherit", "inherit"] });
process.exitCode = await child.exited;

export {};
