import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import { getRegisteredAgentHarness } from "../agents/harness/registry.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { parseUserModelAuthProfileId } from "../state/user-model-account-id.js";
import { resolveScheduledRequester } from "./execution-context.js";
import type { CronRuntimeAuthority } from "./runtime-authority.js";
import { resolveCronRuntimeAuthorityRevision } from "./service/jobs-tool-policy.js";
import type { CronStoredJob } from "./types.js";

async function resolveCronRuntimeAuthorityProfileId(authority: CronRuntimeAuthority) {
  const harness = getRegisteredAgentHarness(authority.runtimeId)?.harness;
  return await harness?.resolveScheduledAuthProfileId?.(authority);
}

export async function cronRuntimeAuthorityUsesPersonalAccount(
  authority: CronRuntimeAuthority | undefined,
): Promise<boolean> {
  const profileId = authority && (await resolveCronRuntimeAuthorityProfileId(authority));
  return Boolean(profileId && parseUserModelAuthProfileId(profileId));
}

export async function resolveCronRuntimeAuthorityOwnerAccount(
  job: CronStoredJob,
  operator: AdmittedRunOperatorAuthority | undefined,
): Promise<string | undefined> {
  const authority = job.runtimeAuthority;
  const requester = resolveScheduledRequester(job);
  const owner =
    requester.kind === "operator-source"
      ? operator?.canonicalIdentity?.profileId
      : requester.kind === "profile"
        ? requester.profileId
        : undefined;
  if (
    !authority ||
    !owner ||
    owner !== job.ownerProfileId ||
    job.runtimeAuthorityRevision !== resolveCronRuntimeAuthorityRevision(job)
  ) {
    return undefined;
  }
  const profileId = await resolveCronRuntimeAuthorityProfileId(authority);
  return profileId && parseUserModelAuthProfileId(profileId)?.ownerProfileId === owner
    ? profileId
    : undefined;
}

export function transferredCronAuthContext(
  job:
    | Pick<CronStoredJob, "useTransferredOwnerAccount" | "ownerProfileId" | "operatorSource">
    | undefined,
  authority: AdmittedRunOperatorAuthority | undefined,
  entry: SessionEntry | undefined,
  key: string | undefined,
  configuredProfileId?: string,
) {
  if (!job?.useTransferredOwnerAccount) {
    return undefined;
  }
  const id = authority?.canonicalIdentity?.profileId;
  if (
    !id ||
    id !== job.ownerProfileId ||
    job.operatorSource?.source.snapshot.profileId !== id ||
    !entry ||
    !key
  ) {
    throw new Error("The receiving owner's authorized account is unavailable for this automation.");
  }
  const sessionEntry: SessionEntry = {
    sessionId: entry.sessionId,
    updatedAt: entry.updatedAt,
    model: entry.model,
  };
  const pinnedOwner =
    configuredProfileId && parseUserModelAuthProfileId(configuredProfileId)?.ownerProfileId;
  return {
    ...(pinnedOwner && pinnedOwner !== id ? { configuredProfileId: undefined } : {}),
    requesterProfileId: id,
    isNewSession: true,
    sessionKey: key,
    sessionStore: { [key]: sessionEntry },
    sessionEntry,
    storePath: undefined,
    reader: undefined,
  };
}
