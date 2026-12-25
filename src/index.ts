import { createServer } from "node:http";
import app from "./app.js";
import { config } from "./config/env.js";
import { connectToDatabase, disconnectFromDatabase } from "./database/connection.js";
import { createCommunitySocketServer } from "./realtime/communitySocket.js";

async function startServer(): Promise<void> {
  try {
    await connectToDatabase(config.mongoUri);
  } catch {
    // Do not print driver errors: they can contain a credential-bearing URI.
    console.error("Startup failed: unable to connect to the configured database.");
    process.exitCode = 1;
    return;
  }

  const server = createServer(app);
  const io = createCommunitySocketServer(server);
  server.listen(config.port, () => {
    console.log(`DevCraft Community API listening on port ${config.port}.`);
    console.log(`Connected database: ${config.databaseName}.`);
  });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down.`);
    io.close((error) => {
      if (error) {
        console.error("Socket.IO and HTTP server shutdown failed.");
        process.exitCode = 1;
      }
      void disconnectFromDatabase()
        .catch(() => {
          console.error("Database shutdown failed.");
          process.exitCode = 1;
        })
        .finally(() => process.exit(process.exitCode ?? 0));
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

void startServer();
