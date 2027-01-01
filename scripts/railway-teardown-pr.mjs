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

async function main() {
  const projectId = requireEnv("RAILWAY_PROJECT_ID");
  const prNumber = requireEnv("PR_NUMBER");
  const tokenInfo = pickToken();

  const environments = await listEnvironments(tokenInfo, projectId);
  const target = resolveTeardownTarget(environments, prNumber);
  if (!target) {
    console.log(
      `No Railway environment found for PR ${prNumber} (${prEnvironmentCandidates(prNumber).join(" or ")}); skipping teardown`,
    );
    return;
  }

  await deleteEnvironment(tokenInfo, target.id);
  console.log(`Deleted Railway environment ${target.name} (${target.id}) for PR ${prNumber}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
