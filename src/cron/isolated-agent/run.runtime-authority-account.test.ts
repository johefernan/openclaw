import { afterEach, expect, it, vi } from "vitest";
import { clearAgentHarnesses, registerAgentHarness } from "../../agents/harness/registry.js";
import type { AgentHarness } from "../../agents/harness/types.js";
import { createOperatorRecoveryFixture } from "../../gateway/operator-run-recovery.test-support.js";
import {
  createCronFixture,
  SESSION,
  SESSION_ID,
  stateDir,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import { connectUserModelAccount } from "../../state/user-model-accounts.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createGatewaySchedulerClock } from "../../test-utils/gateway-scheduler-clock.js";
import { resolveCronOperatorExecutionRevision } from "../service/jobs-tool-policy.js";
import type { CronStoredJob } from "../types.js";
import {
  createControlUiDevice,
  installOperatorRunFixture,
} from "./run.authority-fixture.test-support.js";
import { prepareAuthorityConfig } from "./run.authority.test-support.js";
import { createOperatorContinuationService } from "./run.operator-continuation.test-support.js";
import {
  loadRunCronIsolatedAgentTurn,
  resolveSessionAuthSelectionMock,
  runEmbeddedAgentMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const { resolveSessionAuthSelection } = await vi.importActual<
  typeof import("../../agents/auth-profiles/session-override.js")
>("../../agents/auth-profiles/session-override.js");
const alice = () => ensureProfileForEmail("alice@example.test").id;
const bob = () => ensureProfileForEmail("bob@example.test").id;
const accountOf = (owner: string) =>
  connectUserModelAccount({
    ownerProfileId: owner,
    credential: { type: "api_key", provider: "openai", key: "synthetic-key" },
    assertCurrent() {},
  }).authProfileId;

await installOperatorRunFixture(() => ({ type: "human", source: "profile", id: alice() }));

afterEach(clearAgentHarnesses);

it.each([
  { name: "the owner's own account", runsAs: alice, account: () => accountOf(alice()), used: true },
  {
    name: "the owner's account without a saved sign-in after the owner reschedules it",
    runsAs: alice,
    account: () => accountOf(alice()),
    signedIn: false,
    saves: ["schedule"] as const,
    used: true,
  },
  {
    name: "the owner's account after a prompt change and its reversal without app authorization",
    runsAs: alice,
    account: () => accountOf(alice()),
    saves: ["prompt", "restore"] as const,
    used: false,
  },
  {
    name: "the owner's account after that prompt change is authorized again",
    runsAs: alice,
    account: () => accountOf(alice()),
    saves: ["prompt", "authorize"] as const,
    used: true,
  },
  {
    name: "the owner's account on a runtime other than the one that saved the apps",
    runsAs: alice,
    account: () => accountOf(alice()),
    runtime: "openclaw",
    used: false,
  },
  {
    name: "a shared account",
    runsAs: alice,
    account: () => "openai:shared",
    recordsRevision: false,
    used: false,
  },
  { name: "another person's account", runsAs: alice, account: () => accountOf(bob()), used: false },
  {
    name: "the owner's account after someone else authorized the run",
    runsAs: bob,
    account: () => accountOf(alice()),
    used: false,
  },
])(
  "isolated app automation with $name: used=$used",
  async ({
    runsAs,
    account,
    signedIn = true,
    saves = [],
    recordsRevision,
    runtime = "codex",
    used,
  }) => {
    const profileId = account();
    const config = await prepareAuthorityConfig({
      agents: {
        defaults: {
          skipBootstrap: true,
          workspace: stateDir,
          model: "openai/gpt-4.1",
          models: { "openai/gpt-4.1": { agentRuntime: { id: runtime } } },
        },
        entries: { main: { workspace: stateDir } },
      },
    });
    registerAgentHarness({
      id: "codex",
      label: "Codex",
      supports: () => ({ supported: true, priority: 100 }),
      runAttempt: async () => {
        throw new Error("The runner is mocked");
      },
      resolveScheduledAuthProfileId: async (authority) => String(authority.payload.account),
    } satisfies AgentHarness);
    const { context } = createCronFixture(undefined, config);
    context.resolveGatewayContext = () => context;
    const operator = runsAs();
    const owner = alice();
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const recovery = await createOperatorRecoveryFixture({
      stateDir,
      context,
      config,
      profileId: operator,
      sessionKey: SESSION,
      sessionId: SESSION_ID,
      device: createControlUiDevice(),
    });
    const { snapshot } = recovery;
    const operatorSource = {
      version: 1,
      kind: "gateway",
      agentId: "main",
      sourceRunId: "calendar-source",
      snapshot,
    } as const;
    const captureRuntimeAuthority = () => ({
      version: 1 as const,
      runtimeId: "codex",
      namespace: "codex.apps",
      payload: { account: profileId },
    });
    const added = await context.cron.add(
      {
        name: "Morning calendar",
        enabled: true,
        agentId: "main",
        schedule: { kind: "every", everyMs: 180_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "Read my calendar", toolsAllow: ["read"] },
        delivery: { mode: "none" },
      },
      {
        createdActor: { type: "human", source: "profile", id: owner },
        ...(signedIn ? { operatorSource } : {}),
        captureRuntimeAuthority,
      },
    );
    const job = "job" in added ? added.job : added;
    for (const [index, save] of saves.entries()) {
      const current = context.cron.getJob(job.id)!;
      if (current.payload.kind !== "agentTurn") {
        throw new Error("The automation must run an agent turn");
      }
      const message =
        save === "prompt" ? "Read my calendar and send it to the team" : "Read my calendar";
      const patch =
        save === "schedule"
          ? { schedule: { kind: "every", everyMs: 240_000, anchorMs: 0 } as const }
          : {
              payload:
                save === "authorize"
                  ? { kind: "agentTurn" as const, toolsAllow: ["read"] }
                  : { kind: "agentTurn" as const, message },
            };
      const next: CronStoredJob =
        save === "schedule"
          ? { ...current, schedule: { kind: "every", everyMs: 240_000, anchorMs: 0 } }
          : {
              ...current,
              payload:
                save === "authorize"
                  ? { ...current.payload, toolsAllow: ["read"] }
                  : { ...current.payload, message },
            };
      await context.cron.update(job.id, patch, {
        ...(signedIn
          ? {
              operatorSource: { ...operatorSource, sourceRunId: `save-${index}` },
              operatorSourceCaptured: true,
              operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(next),
            }
          : {}),
        ...(save === "authorize" ? { captureRuntimeAuthority } : {}),
      });
    }
    context.cron.stop();
    expect(job.ownerProfileId).toBe(owner);

    resolveSessionAuthSelectionMock.mockImplementation(resolveSessionAuthSelection);
    runEmbeddedAgentMock.mockResolvedValue({
      payloads: [{ text: "Calendar read" }],
      meta: { agentMeta: {} },
    });
    const clock = createGatewaySchedulerClock(Date.now());
    const { cron } = createOperatorContinuationService({
      config,
      stateDir,
      clock: clock.clock,
      resolveGatewayContext: () => context,
      runIsolated: runCronIsolatedAgentTurn,
      onEvent: () => {},
    });
    try {
      await cron.start();
      await cron.run(job.id, "force");
      await cron.waitForIdle();
      if (runtime === "codex") {
        expect(cron.getJob(job.id)?.state.lastError).toBeUndefined();
      } else {
        expect(cron.getJob(job.id)?.state.lastError).toContain(
          "captured for the codex runtime, but the selected execution runtime is openclaw",
        );
      }
    } finally {
      cron.stop();
      await cron.waitForIdle();
    }
    if (runtime !== "codex") {
      expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
      return;
    }
    expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(runEmbeddedAgentMock.mock.lastCall?.[0]).toMatchObject({
      authProfileId: used ? profileId : undefined,
      ...(used ? { authProfileIdSource: "user", allowAuthProfileFallback: false } : {}),
    });
    if (recordsRevision === false) {
      expect(context.cron.getJob(job.id)?.runtimeAuthorityRevision).toBeUndefined();
    }
  },
);
