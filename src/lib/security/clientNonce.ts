let documentNonce: string | null = null;

/**
 * The trusted document nonce stamped on `script#livemaid-bootstrap`.
 *
 * Read once and kept in module memory so it survives client/RSC navigation for
 * the lifetime of the document. A missing or empty nonce is a closed integration
 * failure: callers (Monaco/Sonner style factories, ThemeProvider) must not fall
 * back to unnonced DOM insertion.
 */
export function getDocumentNonce(): string {
  if (documentNonce) return documentNonce;
  if (typeof document === "undefined") {
    throw new Error("getDocumentNonce() requires a browser document");
  }
  const bootstrap = document.querySelector<HTMLScriptElement>("script#livemaid-bootstrap");
  const nonce = bootstrap?.nonce;
  if (!nonce) {
    throw new Error("Missing trusted document nonce (script#livemaid-bootstrap)");
  }
  documentNonce = nonce;
  return nonce;
}
