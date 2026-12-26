import { describeError } from "./errors.js";
import { createRuntime } from "./runtime.js";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}

const port = Number(process.env.PORT ?? 3000);

function fail(error: unknown): never {
  console.error("Startup failed:", describeError(error));
  process.exit(1);
}

// Node's default crash report would print the raw message and stack.
process.on("uncaughtException", fail);

try {
  const { app, close } = await createRuntime();
  const server = app.listen(port, (error) => {
    if (error) fail(error);
    console.log(`Twiggy Genie listening on port ${port}`);
  });
  for (const name of ["SIGINT", "SIGTERM"] as const) {
    process.once(name, async () => {
      server.close();
      server.closeAllConnections();
      await close();
      process.exit(0);
    });
  }
} catch (error) {
  fail(error);
}
