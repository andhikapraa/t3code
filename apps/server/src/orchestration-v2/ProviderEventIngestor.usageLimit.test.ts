import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-usage-limit");
const instanceId = ProviderInstanceId.make("codex");
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const stores = (() => {
  const database = SqlitePersistence.layerMemory;
  const persisted = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-usage-limit-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Layer.mergeAll(
    persisted,
    EventSink.layer.pipe(Layer.provide(Layer.mergeAll(persisted, database))),
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
    ProviderInstanceRegistry.layerEmpty,
  ).pipe(Layer.provideMerge(git));
})();

const layer = ProviderEventIngestor.layer.pipe(Layer.provideMerge(stores));

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-usage-limit"),
          title: "Usage limit",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
  return now;
});

const ingestUsageLimit = (ingestor: ProviderEventIngestor.ProviderEventIngestorV2["Service"]) =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    yield* ingestor.ingestNormalized({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-usage-limit"),
      providerInstanceId: instanceId,
      threadId,
      event: {
        type: "turn.terminal",
        driver: CODEX_DRIVER,
        providerThreadId: idAllocator.derive.providerThread({
          driver: CODEX_DRIVER,
          nativeThreadId: "native-thread-limited",
        }),
        providerTurnId: idAllocator.derive.providerTurn({
          driver: CODEX_DRIVER,
          nativeTurnId: "native-turn-limited",
        }),
        runOrdinal: 1,
        failureItemOrdinal: 102,
        status: "failed",
        failure: makeProviderFailure({ message: "429 cooling down", class: "usage_limit" }),
        threadDisposition: "reusable",
      },
    });
    const projection = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
      threadId,
    );
    const errorItem = projection.visibleTurnItems.find(
      (candidate) => candidate.item.type === "error",
    )?.item;
    assert(errorItem?.type === "error");
    return errorItem;
  });

describe("ProviderEventIngestor usage limits", () => {
  it.effect("gives a usage limit without a reset time a short fallback wait", () =>
    Effect.gen(function* () {
      const now = yield* createThread;
      const errorItem = yield* ingestUsageLimit(
        yield* ProviderEventIngestor.ProviderEventIngestorV2,
      );
      const resetAt = errorItem.failure.resetAt;
      assert.ok(resetAt);
      const waitMs = Date.parse(resetAt) - DateTime.toEpochMillis(errorItem.completedAt ?? now);
      assert.equal(waitMs, 5 * 60_000);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("re-reads the upstream limits before choosing a reset time", () =>
    Effect.gen(function* () {
      const now = yield* createThread;
      // The cached snapshot predates the limit; only a refresh shows the full window.
      const resetsAt = DateTime.formatIso(DateTime.add(now, { hours: 2 }));
      const codexProvider = (usedPercent: number) =>
        ({
          instanceId,
          driver: CODEX_DRIVER,
          usageLimits: {
            checkedAt: DateTime.formatIso(now),
            windows: [
              { id: "five_hour", kind: "session", label: "Session", usedPercent, resetsAt },
            ],
          },
        }) as unknown as ServerProvider;
      let providers: ReadonlyArray<ServerProvider> = [codexProvider(80)];
      const refreshed: Array<string> = [];
      const registry = {
        getProviders: Effect.sync(() => providers),
        refreshInstance: (id: ProviderInstanceId) =>
          Effect.sync(() => {
            refreshed.push(id);
            providers = [codexProvider(100)];
            return providers;
          }),
      } as unknown as ProviderRegistry.ProviderRegistry["Service"];
      // The probe behind the snapshot keeps its own cache, which must be dropped first.
      const invalidated: Array<string> = [];
      const instances = {
        getInstance: (id: ProviderInstanceId) =>
          Effect.succeed({
            snapshot: {},
            invalidateCaches: Effect.sync(() => {
              invalidated.push(id);
            }),
          }),
      } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];

      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2.pipe(
        Effect.provide(Layer.fresh(ProviderEventIngestor.layer)),
        Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
        Effect.provideService(ProviderInstanceRegistry.ProviderInstanceRegistry, instances),
      );
      const errorItem = yield* ingestUsageLimit(ingestor);
      assert.deepEqual(invalidated, [instanceId]);
      assert.deepEqual(refreshed, [instanceId]);
      assert.equal(errorItem.failure.resetAt, resetsAt);
    }).pipe(Effect.provide(layer)),
  );
});
