import { createApp } from "./app.js";
import { createPool } from "./db/pool.js";
import { describeError } from "./errors.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}

const port = Number(process.env.PORT ?? 3000);
const trustProxy = Number(process.env.TRUST_PROXY ?? 0);

function fail(error: unknown): never {
  console.error("Startup failed:", describeError(error));
  process.exit(1);
}

// Node's default crash report would print the raw message and stack.
process.on("uncaughtException", fail);

try {
  createApp({ db: createPool(url), trustProxy }).listen(port, (error) => {
    if (error) fail(error);
    console.log(`Twiggy Genie listening on port ${port}`);
  });
} catch (error) {
  fail(error);
}
