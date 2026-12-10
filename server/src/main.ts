import { start } from "./index.ts";

const running = start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    running
      .then((server) => server.close())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
}

running.catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
