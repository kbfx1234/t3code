import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { KiroSettings } from "@t3tools/provider-kiro/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { COMPACT_SLASH_COMMAND } from "@t3tools/provider-core/server/snapshotProbe";
import {
  checkKiroProviderStatus,
  kiroSessionPage,
  kiroSlashCommands,
  kiroUsageLimits,
  parseKiroOverageLimit,
} from "@t3tools/provider-kiro/testing";

const encoder = new TextEncoder();
const settings = Schema.decodeSync(KiroSettings)({ enabled: true });

interface CliOutput {
  readonly stdout: string;
  readonly code: number;
}

function processHandle(output: CliOutput) {
  const answered = Effect.void;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_002),
    exitCode: Effect.as(answered, ChildProcessSpawner.ExitCode(output.code)),
    exitStatus: Effect.as(answered, {
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(output.code),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.unwrap(
      Effect.as(
        answered,
        output.stdout.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(output.stdout)),
      ),
    ),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const KIRO_ACP_ARGS = "acp --agent-engine=v3 --auth-method=cli";
// Kiro CLI 3.6.2's `initialize`: it lists, loads and deletes sessions but cannot resume them.
const KIRO_CAPABILITIES = {
  loadSession: true,
  sessionCapabilities: { list: {}, close: {}, delete: {}, fork: {} },
};
const decodeRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.Union([Schema.String, Schema.Number]), method: Schema.String }),
  ),
);

/**
 * A `kiro-cli acp` that answers `initialize` and `_kiro/config/template` and
 * fails anything else, so a probe that opened a session would fail.
 */
const acpProcess = (template: unknown) =>
  Effect.gen(function* () {
    const output = yield* Queue.unbounded<Uint8Array>();
    const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
    const terminate = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
      Effect.andThen(Queue.shutdown(output)),
      Effect.asVoid,
    );
    const reply = (line: string) => {
      const request = decodeRequest(line);
      const response =
        request.method === "initialize"
          ? {
              result: { protocolVersion: 1, agentCapabilities: KIRO_CAPABILITIES, authMethods: [] },
            }
          : request.method === "_kiro/config/template"
            ? { result: template }
            : { error: { code: -32601, message: `${request.method} is not scripted` } };
      return Queue.offer(
        output,
        encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...response })}\n`),
      );
    };
    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(900_000_003),
      exitCode: Deferred.await(exited),
      exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
      isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
      kill: () => terminate,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.forEach((bytes: Uint8Array) =>
        Effect.forEach(
          new TextDecoder()
            .decode(bytes)
            .split("\n")
            .filter((line) => line.trim().length > 0),
          reply,
        ),
      ),
      stdout: Stream.fromQueue(output),
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });
  });

/** Answers `kiro-cli` invocations by their arguments and records which ran. */
function kiroCli(outputs: Record<string, CliOutput>, template?: unknown) {
  const invoked: Array<string> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const args = ChildProcess.isStandardCommand(command) ? command.args.join(" ") : "";
    invoked.push(args);
    return args === KIRO_ACP_ARGS && template !== undefined
      ? acpProcess(template)
      : Effect.succeed(processHandle(outputs[args] ?? { stdout: "", code: 127 }));
  });
  return { invoked, spawner };
}

const check = (
  outputs: Record<string, CliOutput>,
  options: { readonly template?: unknown; readonly settings?: KiroSettings } = {},
) =>
  Effect.gen(function* () {
    const cli = kiroCli(outputs, options.template);
    const snapshot = yield* checkKiroProviderStatus(options.settings ?? settings, {}).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, cli.spawner),
    );
    return { snapshot, invoked: cli.invoked };
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("KiroProvider", () => {
  // `whoami` outputs recorded from Kiro CLI 2.27.0.
  it.effect("asks for kiro-cli login when Kiro is signed out", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
        "whoami --format json": { stdout: '{"account":null}\n', code: 1 },
      });
      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.version, "2.27.0");
      assert.equal(snapshot.auth.status, "unauthenticated");
      assert.include(snapshot.message ?? "", "kiro-cli login");
    }),
  );

  it.effect("is ready once Kiro reports a signed-in account", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
        "whoami --format json": { stdout: '{"accountType":"ApiKey","email":null}\n', code: 0 },
      });
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.auth.status, "authenticated");
      // The version advisory is what the compatibility check and update UI read.
      assert.equal(snapshot.versionAdvisory?.currentVersion, "2.27.0");
      assert.isFalse(snapshot.versionAdvisory?.canUpdate);
    }),
  );

  // Shape of `kiro-cli chat --list-models --format json` on Kiro CLI 2.27.0, trimmed to three models.
  const KIRO_MODEL_LIST = JSON.stringify({
    models: [
      { model_name: "auto", model_id: "auto", description: "Models chosen by task" },
      { model_name: "claude-sonnet-4.5", model_id: "claude-sonnet-4.5" },
      { model_name: "claude-haiku-4.5", model_id: "claude-haiku-4.5" },
    ],
    default_model: "auto",
  });

  it.effect("lists the signed-in account's models with auto as the Kiro default", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
        "whoami --format json": { stdout: '{"accountType":"SocialGitHub"}\n', code: 0 },
        "chat --list-models --format json": { stdout: `${KIRO_MODEL_LIST}\n`, code: 0 },
      });
      assert.deepEqual(
        snapshot.models.map((model) => [model.slug, model.name, model.isDefault === true]),
        [
          ["default", "auto", true],
          ["claude-sonnet-4.5", "claude-sonnet-4.5", false],
          ["claude-haiku-4.5", "claude-haiku-4.5", false],
        ],
      );
    }),
  );

  it.effect("gives every model, custom ones too, the agent picker Kiro's template lists", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check(
        {
          "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
          "whoami --format json": { stdout: '{"accountType":"SocialGitHub"}\n', code: 0 },
          "chat --list-models --format json": { stdout: KIRO_MODEL_LIST, code: 0 },
        },
        {
          template: {
            configOptions: [
              {
                type: "select",
                id: "mode",
                name: "Mode",
                currentValue: "vibe",
                options: [
                  { value: "vibe", name: "Default" },
                  { value: "reviewer", name: "reviewer" },
                ],
              },
            ],
          },
          settings: { ...settings, customModels: ["my-model"] },
        },
      );
      assert.deepEqual(
        snapshot.models.map((model) => [
          model.slug,
          model.capabilities?.optionDescriptors?.flatMap((descriptor) =>
            descriptor.type === "select" && descriptor.id === "mode"
              ? descriptor.options.map((choice) => choice.id)
              : [],
          ),
        ]),
        [
          ["default", ["vibe", "reviewer"]],
          ["claude-sonnet-4.5", ["vibe", "reviewer"]],
          ["claude-haiku-4.5", ["vibe", "reviewer"]],
          ["my-model", ["vibe", "reviewer"]],
        ],
      );
      // T3 imports Kiro sessions but never deletes one the TUI or Orca may still use.
      assert.deepStrictEqual(snapshot.nativeSessions, {
        canList: true,
        canLoad: true,
        canResume: false,
        canDelete: false,
      });
    }),
  );

  // `_kiro/account/getUsage` as Kiro CLI 3.1.0 answers it, user fields left out.
  it("reads plan credits and the overage past them from Kiro's usage report", () => {
    const report = (currentOverages: number, overageCharges: number, overagesEnabled = true) => ({
      success: true,
      message: "Plan: KIRO PRO MAX | 1 usage breakdowns",
      data: {
        planName: "KIRO PRO MAX",
        billingCycleReset: "2026-12-01",
        overagesEnabled,
        usageBreakdowns: [
          {
            resourceType: "CREDIT",
            displayName: "Credits",
            used: currentOverages > 0 ? 5000 : 4251.08,
            limit: 5000,
            percentage: 85,
            currentOverages,
            overageRate: 0.04,
            overageCharges,
            currency: "USD",
            hasLimit: true,
          },
        ],
      },
    });
    const checkedAt = "2026-11-11T12:00:00.000Z";
    const resetsAt = "2026-12-01T00:00:00.000Z";
    assert.deepStrictEqual(kiroUsageLimits(report(0, 0), checkedAt, 10_000), {
      planName: "KIRO PRO MAX",
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "credits",
            kind: "monthly",
            label: "Credits · 4,251 / 5,000",
            usedPercent: (4251.08 / 5000) * 100,
            resetsAt,
          },
          {
            id: "overage",
            kind: "monthly",
            label: "Overage · 0 / 10,000 · $0.00",
            usedPercent: 0,
            resetsAt,
          },
        ],
      },
    });
    const over = kiroUsageLimits(report(2500, 100), checkedAt, 10_000)?.usageLimits.windows;
    assert.deepStrictEqual(
      over?.map(({ label, usedPercent }) => ({ label, usedPercent })),
      [
        { label: "Credits · 5,000 / 5,000", usedPercent: 100 },
        { label: "Overage · 2,500 / 10,000 · $100.00", usedPercent: 25 },
      ],
    );
    // Without a limit there is no share to fill, so only the amount shows.
    assert.deepStrictEqual(
      kiroUsageLimits(report(2500, 100), checkedAt, undefined)?.usageLimits.windows[1],
      {
        id: "overage",
        kind: "monthly",
        label: "Overage · 2,500 credits · $100.00",
        usedPercent: 0,
        resetsAt,
      },
    );
    assert.deepStrictEqual(
      kiroUsageLimits(report(0, 0, false), checkedAt, 10_000)?.usageLimits.windows.map(
        (window) => window.id,
      ),
      ["credits"],
    );
    assert.isUndefined(kiroUsageLimits({ success: false, message: "denied" }, checkedAt, 10_000));
    assert.strictEqual(parseKiroOverageLimit(" 10,000 "), 10_000);
    assert.isUndefined(parseKiroOverageLimit("lots"));
  });

  // Shapes from Kiro CLI 3.1.0's `available_commands_update`.
  it("offers Kiro's skills and steering as slash commands, without custom agents", () => {
    const kiro = (type: string) => ({ kiro: { type, resource: { resourceType: type } } });
    assert.deepStrictEqual(
      kiroSlashCommands([
        {
          name: "chunked-file-writer",
          description: "Steering: chunked-file-writer",
          input: { type: "text", hint: "optional context" },
          _meta: kiro("steering"),
        },
        {
          name: "context-gatherer",
          description: "Investigates the codebase",
          input: { type: "text", hint: "task to delegate" },
          _meta: kiro("custom-agent"),
        },
        {
          name: "chunked-file-writer",
          description: "Write large files in chunks",
          input: { type: "text", hint: "optional context" },
          _meta: kiro("skill"),
        },
        {
          name: "frontend-slides",
          description: "Steering: frontend-slides",
          _meta: kiro("steering"),
        },
        { name: "compact", description: "Kiro's own compact", _meta: kiro("builtin") },
      ]),
      [
        COMPACT_SLASH_COMMAND,
        {
          name: "chunked-file-writer",
          description: "Write large files in chunks",
          input: { hint: "optional context" },
        },
        { name: "frontend-slides", description: "Steering: frontend-slides" },
      ],
    );
  });

  it("bounds Kiro's session list to the wire contract", () => {
    const page = kiroSessionPage(
      { protocolVersion: 1, agentCapabilities: KIRO_CAPABILITIES },
      {
        sessions: [
          {
            sessionId: "sess_1",
            cwd: "/repo",
            title: ` ${"x".repeat(1_100)} `,
            updatedAt: "2026-11-23T14:26:30.797Z",
            _meta: { kiro: { source: "local" } },
          },
          { sessionId: " ", cwd: "/repo" },
          { sessionId: "sess_2", cwd: "/repo", title: null },
        ],
        nextCursor: "",
      },
    );
    assert.deepStrictEqual(
      page.sessions.map((session) => [session.sessionId, session.title?.length ?? null]),
      [
        ["sess_1", 1_024],
        ["sess_2", null],
      ],
    );
    assert.deepStrictEqual(
      [page.nextCursor, page.canLoad, page.canResume, page.canDelete],
      [null, true, false, false],
    );
  });

  it.effect("never lists models while signed out, where listing would start a browser login", () =>
    Effect.gen(function* () {
      const { snapshot, invoked } = yield* check({
        "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
        "whoami --format json": { stdout: '{"account":null}\n', code: 1 },
        "chat --list-models --format json": { stdout: `${KIRO_MODEL_LIST}\n`, code: 0 },
      });
      assert.notInclude(invoked, "chat --list-models --format json");
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["default"],
      );
    }),
  );
});
