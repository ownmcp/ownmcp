import { owned } from "./job.ts";

const { first } = await owned([]);

console.log(first);

setInterval(() => {}, 1000);
