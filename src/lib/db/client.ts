import { MongoClient } from "mongodb";
import { ensureIndexes } from "./indexes";

declare global {
  var __livemaidMongoClient: MongoClient | undefined;
  var __livemaidMongoIndexes: Promise<void> | undefined;
}

const globalForMongo = globalThis as typeof globalThis & {
  __livemaidMongoClient?: MongoClient;
  __livemaidMongoIndexes?: Promise<void>;
};

export async function getMongoClient(): Promise<MongoClient> {
  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is not set");
  }

  globalForMongo.__livemaidMongoClient ??= new MongoClient(process.env.MONGODB_URI, {
    // Fail fast so the middleware error screen appears instead of hanging for 30s.
    serverSelectionTimeoutMS: 5000,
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

  return globalForMongo.__livemaidMongoClient;
}
