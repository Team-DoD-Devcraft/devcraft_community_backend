import { verify as verifySignature } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { config } from "../config/env.js";

declare global {
  namespace Express {
    interface Request {
      authUser?: { id: string; name?: string };
    }
  }
}

function decodePart(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

function unauthorized(res: Response): void {
  res.status(401).json({ success: false, message: "A valid bearer token is required." });
}

export function authenticate(req: Request, res: Response, next: NextFunction): void {
  const authorization = req.get("authorization");
  const token = authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token) {
    unauthorized(res);
    return;
  }
  if (!config.authJwtPublicKey || !config.authJwtIssuer || !config.authJwtAudience) {
    res.status(503).json({ success: false, message: "Blog authentication is not configured." });
    return;
  }

  try {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("Malformed token");
    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    if (!encodedHeader || !encodedPayload || !encodedSignature) throw new Error("Malformed token");
    const header: unknown = JSON.parse(decodePart(encodedHeader).toString("utf8"));
    const payload: unknown = JSON.parse(decodePart(encodedPayload).toString("utf8"));
    if (!header || typeof header !== "object" || (header as { alg?: unknown }).alg !== "RS256") {
      throw new Error("Unsupported token algorithm");
    }
    if (!payload || typeof payload !== "object") throw new Error("Malformed claims");
    const claims = payload as {
      sub?: unknown;
      iss?: unknown;
      aud?: unknown;
      exp?: unknown;
      nbf?: unknown;
      name?: unknown;
    };
    const now = Math.floor(Date.now() / 1000);
    const audienceMatches =
      claims.aud === config.authJwtAudience ||
      (Array.isArray(claims.aud) && claims.aud.includes(config.authJwtAudience));
    if (
      typeof claims.sub !== "string" ||
      !claims.sub.trim() ||
      claims.iss !== config.authJwtIssuer ||
      !audienceMatches ||
      typeof claims.exp !== "number" ||
      claims.exp <= now ||
      (typeof claims.nbf === "number" && claims.nbf > now)
    )
      throw new Error("Invalid token claims");

    const signatureValid = verifySignature(
      "RSA-SHA256",
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      config.authJwtPublicKey,
      decodePart(encodedSignature),
    );
    if (!signatureValid) throw new Error("Invalid token signature");
    req.authUser = {
      id: claims.sub,
      ...(typeof claims.name === "string" ? { name: claims.name } : {}),
    };
    next();
  } catch {
    unauthorized(res);
  }
}
