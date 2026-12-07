import { RouteAuthError } from "@/lib/auth/routeAuth";
import { MAX_FILE_ID_LENGTH } from "@/lib/api/limits";

const FILE_ID_ALPHABET = /^[A-Za-z0-9_-]+$/;

/**
 * Read a body-supplied cross-record reference (diagram `folderId`, folder `parentId`).
 *
 * Omission, an explicit root selection and a live reference are three distinct values:
 * `undefined` preserves an existing reference on PUT and means root on POST, `null` selects the
 * root, and a well-formed id is looked up by the caller. Anything else is a malformed request,
 * never a silent detach. The id alphabet is the file-id alphabet, not an ObjectId-only shape.
 */
export function readResourceReference(
  body: Record<string, unknown>,
  key: "parentId" | "folderId",
): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, key)) return undefined;
  const value = body[key];
  if (value === null) return null;
  if (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_FILE_ID_LENGTH &&
    FILE_ID_ALPHABET.test(value)
  ) {
    return value;
  }
  throw new RouteAuthError(`Invalid ${key}`, 400);
}
