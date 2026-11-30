import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DATA_DIR = process.env.LIVEMAID_DATA_DIR || path.join(process.cwd(), "data");
const SECRETS_DIR = path.join(DATA_DIR, ".livemaid");

const AUTH_SECRET_FILE = path.join(SECRETS_DIR, "auth-secret");
const AUDIT_PEPPER_FILE = path.join(SECRETS_DIR, "audit-ip-pepper");
const isTest = process.env.NODE_ENV === "test" || process.env.VITEST === "true";

function generateSecret(): string {
  return randomBytes(32).toString("base64");
}

function readSecretFile(filePath: string): string {
  const value = fs.readFileSync(filePath, "utf-8").trim();
  if (!value) throw new Error(`Secret file is empty: ${filePath}`);
  return value;
}

function ensureSecretFile(filePath: string): string {
  if (isTest) return generateSecret();
  try {
    return readSecretFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  fs.mkdirSync(SECRETS_DIR, { recursive: true });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporaryPath, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, `${generateSecret()}\n`, "utf-8");
    } finally {
      fs.closeSync(fd);
    }
    // A hard link publishes complete bytes without replacing another initializer's key.
    try {
      fs.linkSync(temporaryPath, filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return readSecretFile(filePath);
  } finally {
    fs.unlinkSync(temporaryPath);
  }
}

export function ensureAuthSecret(): string {
  const env = process.env.AUTH_SECRET;
  if (env) return env;

  const value = ensureSecretFile(AUTH_SECRET_FILE);
  process.env.AUTH_SECRET = value;
  return value;
}

export function ensureAuditIpPepper(): string {
  const env = process.env.AUDIT_IP_PEPPER;
  if (env) return env;

  const value = ensureSecretFile(AUDIT_PEPPER_FILE);
  process.env.AUDIT_IP_PEPPER = value;
  return value;
}
