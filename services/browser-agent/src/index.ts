import { loadAgentConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { startAgent } from "./server.js";

async function main(): Promise<void> {
  const config = loadAgentConfig();
  const logger = createLogger(config.logLevel);
  try {
    await startAgent(config, logger);
  } catch {
    logger.error("agent_start_failed");
    process.exit(1);
  }
}

void main();
