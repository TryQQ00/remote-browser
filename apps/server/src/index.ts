import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const { app } = await buildApp(config);
  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, "shutting down");
    try {
      await app.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  try {
    await app.listen({ host: config.host, port: config.port });
    app.log.info(
      {
        port: config.port,
        slots: config.slots.length,
        web: config.webDistDir,
      },
      "remote-browser server started",
    );
  } catch (error) {
    app.log.error({ code: (error as { code?: string }).code ?? "startup_failed" }, "startup failed");
    process.exit(1);
  }
}

void main();
