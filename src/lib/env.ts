export function getEnvironment(): string {
  const mode = process.env.NODE_ENV === "development" ? "Dev" : "Prod";
  const demo = isDemoMode() ? " Demo" : "";
  return `${mode}${demo}`;
}

export function isDemoMode(): boolean {
  return process.env.MODE?.trim().toUpperCase() === "DEMO";
}

/** Required 2.x upgrade vars that are unset; drives the dashboard upgrade notice. */
export function getMissingUpgradeEnv(): string[] {
  return ["BASE_URL", "MONGODB_URI"].filter((name) => !process.env[name]?.trim());
}

export function getRawVersion(): string {
  return process.env.NEXT_PUBLIC_APP_VERSION || "0.0.0";
}

export function getDisplayVersion(): string {
  return `${getRawVersion()} (${getEnvironment()})`;
}
