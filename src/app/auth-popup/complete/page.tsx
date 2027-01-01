import { PopupComplete } from "./PopupComplete";

export default async function PopupCompletePage({
  searchParams,
}: {
  searchParams: Promise<{ attempt?: string | string[] }>;
}) {
  const { attempt } = await searchParams;
  return <PopupComplete attempt={typeof attempt === "string" ? attempt : ""} />;
}
