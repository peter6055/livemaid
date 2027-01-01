export function getEnvironment(): string {
  const mode = process.env.NODE_ENV === "development" ? "Dev" : "Prod";
  const demo = isDemoMode() ? " Demo" : "";
  return `${mode}${demo}`;
}

export function isDemoMode(): boolean {
  return process.env.MODE?.trim().toUpperCase() === "DEMO";
}

export function getRawVersion(): string {
  return process.env.NEXT_PUBLIC_APP_VERSION || "0.0.0";
}

export function getDisplayVersion(): string {
  return `${getRawVersion()} (${getEnvironment()})`;
}
