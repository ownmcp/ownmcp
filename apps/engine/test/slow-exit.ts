const exit = process.exit.bind(process);

Object.assign(process, { exit: (code?: number) => void setTimeout(() => exit(code), 1_000) });
