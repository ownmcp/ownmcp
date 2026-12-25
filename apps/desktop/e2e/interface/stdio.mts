import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { parseArgs } from "node:util";

const { positionals: [endpointFile = ""], values } = parseArgs({ allowPositionals: true, options: { "client-profile": { type: "string", default: "default" }, installation: { type: "string", default: "" } } });

const socket = createConnection(readFileSync(endpointFile, "utf8"));
socket.write(`ownmcp mcp ${values["client-profile"]} installation=${values.installation}\n`);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
