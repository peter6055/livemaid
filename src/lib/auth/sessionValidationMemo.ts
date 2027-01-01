// Request-scoped session-validation memo store. Leaf module (node builtins only) so
// `src/lib/security/apiCache.ts` can import it even in the `next.config.ts` loader context,
// which cannot resolve the `@/` alias or app module graphs.
import { AsyncLocalStorage } from "node:async_hooks";

/** Values are `validateSessionIdentity` promises; typed loosely to avoid an import cycle. */
export const sessionValidationMemo = new AsyncLocalStorage<Map<string, Promise<unknown>>>();

export function withSessionValidationMemo<T>(fn: () => Promise<T>): Promise<T> {
  if (sessionValidationMemo.getStore()) return fn();
  return sessionValidationMemo.run(new Map(), fn);
}
