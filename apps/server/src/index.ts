import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const app = await buildApp(config, {
  logger: true,
  // A nonzero exit makes systemd restart Sysmate, which applies the staged restore.
  onRestore: () => void app.close().then(() => process.exit(1)),
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close().then(() => process.exit(0)));
}

await app.listen({ host: config.host, port: config.port });
