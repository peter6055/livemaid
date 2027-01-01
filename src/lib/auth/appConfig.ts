import { isDemoMode } from "@/lib/env";

function envTruthy(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function mongoUriConfigured(): boolean {
  return !!process.env.MONGODB_URI;
}

export function areOidcCredentialsConfigured(): boolean {
  return !!(
    process.env.AUTH_OIDC_ISSUER &&
    process.env.AUTH_OIDC_CLIENT_ID &&
    process.env.AUTH_OIDC_CLIENT_SECRET
  );
}

// Demo mode is read-only and never uses the user layer.
export function workspacesRequested(): boolean {
  return !isDemoMode() && process.env.MODE?.trim().toUpperCase() === "WORKSPACE";
}

/**
 * Opt into trusting the issuer's email when it authenticates users itself but omits the
 * `email_verified` claim (Cloudflare Access). A pending invite is claimed by email, so only
 * enable this for an issuer that controls email verification.
 */
export function oidcTrustsUnverifiedEmail(): boolean {
  return envTruthy(process.env.AUTH_OIDC_TRUST_UNVERIFIED_EMAIL);
}

export function isAuthConfigurationComplete(): boolean {
  return mongoUriConfigured() && areOidcCredentialsConfigured();
}

// Enabling workspaces opts into auth even when Mongo/OIDC are missing: every
// caller then requires a session, so a partial config fails closed instead of
// serving the on-disk data anonymously.
export function isAuthEnabled(): boolean {
  return workspacesRequested();
}
