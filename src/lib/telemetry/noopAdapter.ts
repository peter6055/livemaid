import type { TelemetryAdapter } from "./types";

export function createNoopAdapter(): TelemetryAdapter {
  return {
    kind: "noop",

    send() {
      return undefined;
    },

    async flush() {},

    dispose() {},
  };
}
