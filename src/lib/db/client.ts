import { MongoClient } from "mongodb";
import { ensureIndexes } from "./indexes";
import { getDeploymentId } from "@/lib/auth/deploymentIdentity";

declare global {
  var __livemaidMongoClient: MongoClient | undefined;
  var __livemaidMongoIndexes: Promise<void> | undefined;
  var __livemaidReadinessMongoClient: MongoClient | undefined;
}

const globalForMongo = globalThis as typeof globalThis & {
  __livemaidMongoClient?: MongoClient;
  __livemaidMongoIndexes?: Promise<void>;
  __livemaidReadinessMongoClient?: MongoClient;
};

/** Deployment-specific client label so recovery can find this deployment's sessions in currentOp. */
function deploymentAppName(): string {
  try {
    return `livemaid-${getDeploymentId()}`;
  } catch {
    return "livemaid";
  }
}

export async function getMongoClient(): Promise<MongoClient> {
  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is not set");
  }

  globalForMongo.__livemaidMongoClient ??= new MongoClient(process.env.MONGODB_URI, {
    // Fail fast so the middleware error screen appears instead of hanging for 30s.
    serverSelectionTimeoutMS: 5000,
    appName: deploymentAppName(),
    minPoolSize: 1,
    maxPoolSize: 20,
  });

  // Only a fully successful initialization is cached: an incomplete attempt (optional
  // index failed) or a Mongo outage is retried on the next call, and a failed attempt
  // fails the current request rather than serving it without its integrity constraints.
  let attempt = globalForMongo.__livemaidMongoIndexes;
  if (!attempt) {
    attempt = ensureIndexes(globalForMongo.__livemaidMongoClient.db()).then(
      (complete) => {
        if (!complete) globalForMongo.__livemaidMongoIndexes = undefined;
      },
      (error: unknown) => {
        globalForMongo.__livemaidMongoIndexes = undefined;
        throw error;
      },
    );
    globalForMongo.__livemaidMongoIndexes = attempt;
  }
  await attempt;

  // Production caller for audit verification (#256): bounded periodic partition checks run after
  // the store is usable. The module guards against duplicate timers and absent audit config.
  void import("@/lib/auth/auditVerifier")
    .then((module) => module.startAuditIntegritySupervisor())
    .catch(() => undefined);

  return globalForMongo.__livemaidMongoClient;
}

/**
 * Read-only-use pool for readiness (#252). Same URI/database/principal/appName as the app
 * client, but it never runs index DDL, provisioning or the audit supervisor. Cached as a
 * client only; readiness verdicts are never cached here.
 */
export function getMongoReadinessClient(): MongoClient {
  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is not set");
  }
  globalForMongo.__livemaidReadinessMongoClient ??= new MongoClient(process.env.MONGODB_URI, {
    appName: deploymentAppName(),
    maxPoolSize: 2,
    minPoolSize: 0,
    serverSelectionTimeoutMS: 1500,
    connectTimeoutMS: 1500,
    socketTimeoutMS: 1500,
    waitQueueTimeoutMS: 1000,
    retryReads: false,
  });
  return globalForMongo.__livemaidReadinessMongoClient;
}
