import {
  cloudflareConfigFromEnv,
  deletePrOidcAppByName,
  prAppName,
} from "./cloudflare-oidc-app.mjs";
import {
  gql,
  listEnvironments,
  pickEnvironment,
  pickToken,
  prEnvironmentCandidates,
  requireEnv,
} from "./railway-deploy-pr.mjs";

export async function deleteEnvironment(tokenInfo, id) {
  const data = await gql(
    tokenInfo,
    `mutation environmentDelete($id: String!) {
      environmentDelete(id: $id)
    }`,
    { id },
  );
  return data.environmentDelete;
}

export function resolveTeardownTarget(environments, prNumber) {
  return pickEnvironment(environments, prEnvironmentCandidates(prNumber)) ?? null;
}

async function removeCloudflareApp(serviceName, prNumber) {
  const config = cloudflareConfigFromEnv();
  if (!config) {
    console.log("Cloudflare OIDC app cleanup skipped: CLOUDFLARE_API_TOKEN is not set");
    return;
  }
  const name = prAppName({ serviceName, prNumber });
  const deleted = await deletePrOidcAppByName({ config, name });
  console.log(
    deleted > 0
      ? `Deleted Cloudflare OIDC app ${name} for PR ${prNumber}`
      : `No Cloudflare OIDC app named ${name} found for PR ${prNumber}`,
  );
}

async function main() {
  const projectId = requireEnv("RAILWAY_PROJECT_ID");
  const serviceName = requireEnv("RAILWAY_SERVICE_NAME");
  const prNumber = requireEnv("PR_NUMBER");
  const tokenInfo = pickToken();

  const environments = await listEnvironments(tokenInfo, projectId);
  const target = resolveTeardownTarget(environments, prNumber);
  if (!target) {
    console.log(
      `No Railway environment found for PR ${prNumber} (${prEnvironmentCandidates(prNumber).join(" or ")}); skipping Railway teardown`,
    );
  } else {
    await deleteEnvironment(tokenInfo, target.id);
    console.log(`Deleted Railway environment ${target.name} (${target.id}) for PR ${prNumber}`);
  }

  await removeCloudflareApp(serviceName, prNumber);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
