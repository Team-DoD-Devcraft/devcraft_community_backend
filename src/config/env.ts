import "dotenv/config";

const DATABASE_NAME = "devcraft_blogs_community";
const DEFAULT_PORT = 5004;

function requiredEnvironmentVariable(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parsePort(value: string | undefined): number {
  if (!value?.trim()) return DEFAULT_PORT;

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535.");
  }
  return port;
}

function parseMongoUri(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("MONGO_URI must be a valid MongoDB connection URI.");
  }
  if (
    (parsed.protocol !== "mongodb:" && parsed.protocol !== "mongodb+srv:") ||
    !parsed.hostname
  ) {
    throw new Error("MONGO_URI must use mongodb:// or mongodb+srv://.");
  }
  return value;
}

const nodeEnv = process.env.NODE_ENV?.trim() || "development";
if (!["development", "test", "production"].includes(nodeEnv)) {
  throw new Error("NODE_ENV must be development, test, or production.");
}

function parseFrontendOrigins(value: string | undefined): string[] {
  if (!value?.trim()) {
    if (nodeEnv === "production") {
      throw new Error("Missing required environment variable: FRONTEND_URL");
    }
    return ["http://localhost:5173"];
  }

  return value.split(",").map((entry) => {
    const candidate = entry.trim();
    let origin: URL;
    try {
      origin = new URL(candidate);
    } catch {
      throw new Error("FRONTEND_URL must contain valid HTTP or HTTPS origins.");
    }

    if (
      (origin.protocol !== "http:" && origin.protocol !== "https:") ||
      !origin.hostname ||
      origin.username ||
      origin.password ||
      (origin.pathname !== "" && origin.pathname !== "/") ||
      origin.search ||
      origin.hash
    ) {
      throw new Error("FRONTEND_URL must contain valid HTTP or HTTPS origins.");
    }

    return origin.origin;
  });
}

const authJwtPublicKey = process.env.AUTH_JWT_PUBLIC_KEY?.trim().replace(/\\n/g, "\n") || undefined;
const authJwtIssuer = process.env.AUTH_JWT_ISSUER?.trim() || undefined;
const authJwtAudience = process.env.AUTH_JWT_AUDIENCE?.trim() || undefined;
const authSettingsCount = [authJwtPublicKey, authJwtIssuer, authJwtAudience].filter(Boolean).length;
if (authSettingsCount !== 0 && authSettingsCount !== 3) {
  throw new Error("AUTH_JWT_PUBLIC_KEY, AUTH_JWT_ISSUER, and AUTH_JWT_AUDIENCE must be configured together.");
}

export const config = Object.freeze({
  port: parsePort(process.env.PORT),
  nodeEnv,
  mongoUri: parseMongoUri(requiredEnvironmentVariable("MONGO_URI")),
  databaseName: DATABASE_NAME,
  frontendOrigins: parseFrontendOrigins(process.env.FRONTEND_URL),
  authJwtPublicKey,
  authJwtIssuer,
  authJwtAudience,
});
