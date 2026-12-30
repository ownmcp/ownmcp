import { connect } from "node:net";

const socket = connect({ path: process.argv[2] ?? "" });
const stop = () => process.exit(0);

process.stdin.pipe(socket).pipe(process.stdout);
for (const event of ["close", "error"] as const) socket.once(event, stop);
process.stdin.once("end", stop);
