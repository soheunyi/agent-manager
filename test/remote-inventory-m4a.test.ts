import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import {
  REMOTE_REACHABILITY_STATES,
  filterRemoteInventoryByWorkstream,
  formatRemoteQualifiedId,
  isRemoteQualifiedId,
  parseRemoteQualifiedId,
  remoteInventorySignature,
  type RemoteHostsConfig,
  type SavedHerdrMachine,
} from "../shared/remoteHosts.ts";
import {
  DEFAULT_REMOTE_PROBE_TUNING,
  emptyRemoteHostsConfig,
  loadRemoteHostsConfig,
  parseRemoteHostsConfig,
  validateHerdrSession,
  validateKnownHostsFile,
  validateMachineId,
  validateSshTarget,
} from "../server/remoteHostsConfig.ts";
import {
  DEFAULT_SSH_CONTROL_DIR,
  MAX_UNIX_SOCKET_PATH_BYTES,
  OPENSSH_CONTROL_TMP_RESERVE_BYTES,
  SSH_CONTROL_PERSIST,
  buildControlSocketPath,
  buildHostKeyLookupArgs,
  buildMachineListArgs,
  buildMachineStatusArgs,
  buildPinnedSshArgs,
  buildRemoteAgentListArgs,
  buildSshResolveArgs,
  classifyRemoteError,
  computeSshKeySha256Fingerprint,
  createHerdrRemoteRunner,
  ensurePrivateSshControlDir,
  noninteractiveSshEnv,
  parseKnownHostsEntries,
  parseKnownHostsFingerprints,
  parseMachineStatusJson,
  parseRemoteAgentListPayload,
  parseSavedMachinesJson,
  parseSshTarget,
  selectPinnedKnownHostsEntries,
  validateSshControlPath,
  type HostKeyCheckResult,
  type MachineStatusCheckResult,
  type RemoteAgentListResult,
  type RemoteProbeRunner,
  type RemoteRawAgent,
} from "../server/remoteHerdrRunner.ts";
import { RemoteHostMonitor, computeBackoffDelayMs } from "../server/remoteInventory.ts";
import { handleRemoteInventoryRoute } from "../server/remoteInventoryRoutes.ts";
import { Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import { resolveAgentRef } from "../server/actions.ts";
import { orchestratorChanges, workerChanges } from "../server/health.ts";
import { openTarget } from "../server/open.ts";
import { RemoteHosts, REACHABILITY_LABEL, formatInventoryAge } from "../web/src/RemoteHosts.tsx";

const tempDirs: string[] = [];
const monitors: RemoteHostMonitor[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m4a-test-"));
  tempDirs.push(dir);
  return dir;
}

function trackMonitor(m: RemoteHostMonitor): RemoteHostMonitor {
  monitors.push(m);
  return m;
}

afterEach(() => {
  while (monitors.length > 0) monitors.pop()!.stop();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeRawAgent(overrides: Partial<RemoteRawAgent> = {}): RemoteRawAgent {
  return {
    pane_id: "w1:p1",
    workspace_id: "w1",
    tab_id: "t1",
    terminal_id: "term-1",
    agent: "codex",
    agent_status: "working",
    cwd: "/srv/work/project",
    foreground_cwd: "/srv/work/project",
    focused: false,
    name: "worker-1",
    title: "worker-1",
    terminal_title_stripped: "codex · worker-1",
    agent_session: { value: "sess-shared-123" },
    ...overrides,
  };
}

function makeConfig(overrides: Partial<RemoteHostsConfig> = {}): RemoteHostsConfig {
  return {
    ...emptyRemoteHostsConfig(),
    polling: {
      ...DEFAULT_REMOTE_PROBE_TUNING,
      intervalMs: 30_000,
      timeoutMs: 2_000,
      maxConcurrency: 3,
      baseBackoffMs: 10_000,
      maxBackoffMs: 80_000,
      jitterRatio: 0.2,
      staleAfterMs: 90_000,
    },
    ...overrides,
  };
}

describe("M4a host-qualified IDs, parsers, validators, and noninteractive guards", () => {
  it("encodes and parses (machineId, hostLocalId) bijectively even with colons in pane IDs", () => {
    const qid = formatRemoteQualifiedId("m:gpu-1", "w1:p1");
    expect(qid.startsWith("remote:")).toBe(true);
    expect(isRemoteQualifiedId(qid)).toBe(true);
    expect(parseRemoteQualifiedId(qid)).toEqual({ machineId: "m:gpu-1", hostLocalId: "w1:p1" });
    expect(parseRemoteQualifiedId("w1:p1")).toBeNull();
    expect(parseRemoteQualifiedId("remote:onlyone")).toBeNull();
    expect(parseRemoteQualifiedId("remote:a:b:c")).toBeNull();
  });

  it("omits down_confirmed from reachability states", () => {
    expect((REMOTE_REACHABILITY_STATES as readonly string[]).includes("down_confirmed")).toBe(false);
    expect(REMOTE_REACHABILITY_STATES).toContain("ssh_reachable_herdr_unavailable");
    expect(REMOTE_REACHABILITY_STATES).toContain("transport_unreachable");
    expect(REMOTE_REACHABILITY_STATES).toContain("never_probed");
  });

  it("blocks SSH option injection, invalid machine IDs, and insecure known_hosts bypasses", () => {
    expect(validateSshTarget("alice@100.64.0.10").ok).toBe(true);
    expect(validateSshTarget("gpu-box").ok).toBe(true);
    expect(validateSshTarget("-oProxyCommand=id").ok).toBe(false);
    expect(validateSshTarget("user@host; rm -rf /").ok).toBe(false);
    expect(validateSshTarget("user@host\nfoo").ok).toBe(false);

    expect(validateMachineId("4f3486ccb3135be212479c68dff7aed5").ok).toBe(true);
    expect(validateMachineId("--remote").ok).toBe(false);
    expect(validateMachineId("bad id").ok).toBe(false);

    expect(validateKnownHostsFile("/tmp/test_known_hosts").ok).toBe(true);
    expect(validateKnownHostsFile("/dev/null").ok).toBe(false);
    expect(validateKnownHostsFile("NONE").ok).toBe(false);
  });

  it("builds strictly noninteractive env and never emits insecure SSH host-key flags", () => {
    const env = noninteractiveSshEnv({ PATH: "/usr/bin", SSH_ASKPASS: "/usr/bin/askpass", DISPLAY: ":0" });
    expect(env.SSH_ASKPASS).toBeUndefined();
    expect(env.SSH_ASKPASS_REQUIRE).toBe("never");
    expect(env.DISPLAY).toBe("");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");

    const allArgs = [
      ...buildMachineListArgs(),
      ...buildRemoteAgentListArgs("machine-1"),
      ...buildMachineStatusArgs("machine-1"),
      ...buildSshResolveArgs("alice@100.64.0.10"),
      ...buildHostKeyLookupArgs("100.64.0.10", "/tmp/known_hosts"),
    ].join(" ");
    expect(allArgs).not.toMatch(/StrictHostKeyChecking=no/i);
    expect(allArgs).not.toMatch(/accept-new/i);
    expect(allArgs).not.toMatch(/\/dev\/null/i);
    expect(buildRemoteAgentListArgs("machine-1")).toEqual(["--machine", "machine-1", "agent", "list"]);
  });

  it("parses SSH targets, known_hosts fingerprints, saved machines, and complete vs partial agent payloads", () => {
    expect(parseSshTarget("alice@100.64.0.10")).toEqual({ user: "alice", host: "100.64.0.10", port: null });
    expect(parseSshTarget("alice@[100.64.0.10]:2222")).toEqual({ user: "alice", host: "100.64.0.10", port: 2222 });
    expect(parseSshTarget("ssh://bob@gpu.ts.net:2200")).toEqual({ user: "bob", host: "gpu.ts.net", port: 2200 });

    const fps = parseKnownHostsFingerprints(
      "# Host 100.64.0.10 found: line 3\n256 SHA256:abc123XYZ 100.64.0.10 (ED25519)\n3072 SHA256:rsa999 100.64.0.10 (RSA)\n",
    );
    expect(fps).toEqual(["SHA256:abc123XYZ", "SHA256:rsa999"]);

    const saved = parseSavedMachinesJson(
      JSON.stringify([
        { id: "m1", label: "gpu-a", target: "user@100.64.0.1", session: "default", enabled: true },
        { id: "m2", label: "gpu-b", target: "user@100.64.0.2", session: "work", enabled: false },
      ]),
    );
    expect(saved).toHaveLength(2);
    expect(saved[1]!.enabled).toBe(false);

    const okRes = parseRemoteAgentListPayload(JSON.stringify({ result: { agents: [makeRawAgent()] } }));
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.agents).toHaveLength(1);

    const truncated = parseRemoteAgentListPayload('{"result":{"agents":[{"pane_id":"w1:p1"');
    expect(truncated.ok).toBe(false);
    if (!truncated.ok) expect(truncated.failureCategory).toBe("partial_enumeration");

    const explicitPartial = parseRemoteAgentListPayload(JSON.stringify({ partial: true, agents: [makeRawAgent()] }));
    expect(explicitPartial.ok).toBe(false);
    if (!explicitPartial.ok) expect(explicitPartial.failureCategory).toBe("partial_enumeration");

    const missingPaneId = parseRemoteAgentListPayload(JSON.stringify({ agents: [{ workspace_id: "w1" }] }));
    expect(missingPaneId.ok).toBe(false);
    if (!missingPaneId.ok) expect(missingPaneId.failureCategory).toBe("partial_enumeration");
  });

  it("classifies SSH vs herdr errors honestly without inventing down_confirmed", () => {
    expect(classifyRemoteError("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!")).toMatchObject({
      failureCategory: "host_key_changed",
      reachability: "host_key_error",
    });
    expect(classifyRemoteError("Host key verification failed.")).toMatchObject({
      failureCategory: "host_key_unverified",
      reachability: "host_key_error",
    });
    expect(classifyRemoteError("Permission denied (publickey).")).toMatchObject({
      failureCategory: "auth_required",
      reachability: "auth_failed",
    });
    expect(classifyRemoteError("remote herdr server is not running (ENOENT herdr.sock)")).toMatchObject({
      failureCategory: "ssh_reachable_herdr_unavailable",
      reachability: "ssh_reachable_herdr_unavailable",
    });
    expect(classifyRemoteError("ssh: connect to host 100.64.0.9 port 22: Operation timed out")).toMatchObject({
      failureCategory: "timeout",
      reachability: "transport_unreachable",
    });
    expect(classifyRemoteError("ssh: Could not resolve hostname gpu-box: nodename nor servname provided")).toMatchObject({
      failureCategory: "transport_unreachable",
      reachability: "transport_unreachable",
    });

    const parsedStatus = parseMachineStatusJson(
      JSON.stringify([{ id: "m1", ssh_reachable: true, server_reachable: false, detail: "herdr server stopped" }]),
      "m1",
    );
    expect(parsedStatus).toMatchObject({
      ok: false,
      reachability: "ssh_reachable_herdr_unavailable",
      failureCategory: "ssh_reachable_herdr_unavailable",
    });
  });

  it("loads remote-hosts.json from disposable temp path, defaults intervalMs to 180000, and retains the 5000 ms floor", () => {
    const dir = makeTempDir();
    expect(DEFAULT_REMOTE_PROBE_TUNING.intervalMs).toBe(180_000);

    const missing = loadRemoteHostsConfig(path.join(dir, "does-not-exist.json"));
    expect(missing.configured).toBe(false);
    expect(missing.error).toBeNull();
    expect(missing.config.polling.intervalMs).toBe(180_000);
    expect(parseRemoteHostsConfig({}).config.polling.intervalMs).toBe(180_000);

    const defaultIntervalCfgPath = path.join(dir, "default-interval.json");
    fs.writeFileSync(defaultIntervalCfgPath, JSON.stringify({ hosts: [{ machineId: "m-default" }] }));
    const loadedDefault = loadRemoteHostsConfig(defaultIntervalCfgPath);
    expect(loadedDefault.configured).toBe(true);
    expect(loadedDefault.config.polling.intervalMs).toBe(180_000);

    const customIntervalCfgPath = path.join(dir, "custom-interval.json");
    fs.writeFileSync(customIntervalCfgPath, JSON.stringify({ hosts: [{ machineId: "m-custom" }], polling: { intervalMs: 15_000 } }));
    expect(loadRemoteHostsConfig(customIntervalCfgPath).config.polling.intervalMs).toBe(15_000);

    const cfgPath = path.join(dir, "remote-hosts.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        designatedHubId: "hub-main",
        hosts: [
          {
            machineId: "m-1",
            labelHint: "gpu-east",
            workstreamIds: ["ws-1", "ws-1", "ws-2"],
            expectedHostKeyFingerprint: "SHA256:expected123",
            knownHostsFile: "/tmp/custom_known_hosts",
          },
        ],
        polling: { intervalMs: 100, timeoutMs: 999_999, maxConcurrency: 99 },
      }),
    );
    const loaded = loadRemoteHostsConfig(cfgPath);
    expect(loaded.configured).toBe(true);
    expect(loaded.error).toBeNull();
    expect(loaded.config.designatedHubId).toBe("hub-main");
    expect(loaded.config.hosts).toEqual([
      {
        machineId: "m-1",
        labelHint: "gpu-east",
        workstreamIds: ["ws-1", "ws-2"],
        expectedHostKeyFingerprint: "SHA256:expected123",
        knownHostsFile: "/tmp/custom_known_hosts",
        monitor: true,
      },
    ]);
    // Polling bounds are clamped safely.
    expect(loaded.config.polling.intervalMs).toBe(5_000);
    expect(loaded.config.polling.timeoutMs).toBe(30_000);
    expect(loaded.config.polling.maxConcurrency).toBe(8);

    const parsedBad = parseRemoteHostsConfig({ hosts: [{ machineId: "m-1", knownHostsFile: "/dev/null" }] });
    expect(parsedBad.config.hosts[0]!.knownHostsFile).toBeNull();
    expect(parsedBad.error).toMatch(/bypass host-key verification/i);
  });
});

describe("M4a collisions & isolation from local reconciliation, actions, health, and open", () => {
  it("keeps identical remote pane_id / name / session IDs distinct across hosts and invisible to local AM paths", async () => {
    let clock = 1_700_000_000_000;
    const savedMachines: SavedHerdrMachine[] = [
      { id: "machine-a", label: "gpu-alpha", target: "user@100.64.0.11", session: "default", enabled: true },
      { id: "machine-b", label: "gpu-beta", target: "user@100.64.0.12", session: "default", enabled: true },
    ];
    const runner: RemoteProbeRunner = {
      async listSavedMachines() {
        return savedMachines;
      },
      async verifyHostKey(m) {
        return { status: "verified", fingerprints: [`SHA256:fp-${m.id}`], error: null };
      },
      async listRemoteAgents(m) {
        return {
          ok: true,
          complete: true,
          agents: [
            makeRawAgent({
              pane_id: "w1:p1",
              name: "orch-alpha",
              agent: "codex",
              agent_status: "blocked",
              agent_session: { value: "sess-collision-999" },
              cwd: `/srv/${m.id}/repo`,
            }),
          ],
        };
      },
    };

    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-primary",
        config: makeConfig({
          designatedHubId: "hub-primary",
          hosts: [
            { machineId: "machine-a", workstreamIds: ["ws-1"] },
            { machineId: "machine-b", workstreamIds: ["ws-2"] },
          ],
        }),
        runner,
        now: () => clock,
      }),
    );

    const remoteSnap = await monitor.probeNow();
    expect(remoteSnap.agents).toHaveLength(2);
    const [a1, a2] = remoteSnap.agents;
    expect(a1!.machineId).toBe("machine-a");
    expect(a2!.machineId).toBe("machine-b");
    expect(a1!.hostLocalId).toBe("w1:p1");
    expect(a2!.hostLocalId).toBe("w1:p1");
    expect(a1!.qualifiedId).not.toBe(a2!.qualifiedId);
    expect(a1!.workstreamIds).toEqual(["ws-1"]);
    expect(a2!.workstreamIds).toEqual(["ws-2"]);
    expect(a1!.readOnly).toBe(true);

    // Local registry & local actions with the EXACT SAME pane_id ("w1:p1"), name ("orch-alpha"), and session ("sess-collision-999").
    const dbFile = path.join(makeTempDir(), "registry.db");
    const reg = new Registry(dbFile);
    try {
      const localView = herdrAgentToView({
        pane_id: "w1:p1",
        workspace_id: "w1",
        tab_id: "t1",
        agent: "codex",
        agent_status: "idle",
        cwd: "/local/repo",
        focused: true,
        name: "orch-alpha",
        agent_session: { value: "sess-collision-999" },
      });
      const rows = reg.reconcile([localView], clock, true);
      const finalized = finalizeKeys([localView], rows);
      const localAgent = { ...finalized.views[0]!, id: rows.get(localView.key)!.id };

      // Remote entries never enter local reconcile or resolveAgentRef.
      expect(finalized.views).toHaveLength(1);
      expect(resolveAgentRef("w1:p1", [localAgent])?.id).toBe(localAgent.id);
      expect(resolveAgentRef(a1!.qualifiedId, [localAgent])).toBeNull();
      expect(resolveAgentRef(a2!.qualifiedId, [localAgent])).toBeNull();

      // Local health/revive & openTarget only operate on local Snapshot.agents (status idle, NOT remote blocked!).
      const ws = { id: "ws-1", name: "Alpha", mainId: null, threadIds: [], orchestratorId: localAgent.id };
      const orchEvents = orchestratorChanges(new Map(), [localAgent], [ws], clock);
      expect(orchEvents.events).toHaveLength(0);
      const workerEvents = workerChanges(new Map(), [localAgent], [ws], [], clock);
      expect(workerEvents.events.size).toBe(0);
      expect(openTarget(localAgent, new Map([[localAgent.key, localAgent]]))).toEqual({ kind: "herdr", paneId: "w1:p1" });
    } finally {
      reg.close();
    }
  });
});

describe("M4a reachability semantics, host-key verification, timeout/partial stale retention, and recovery", () => {
  it("distinguishes never_probed, online, timeout/stale retention, partial read retention, ssh_reachable_herdr_unavailable, and recovery", async () => {
    let clock = 1_700_000_000_000;
    const saved: SavedHerdrMachine[] = [
      { id: "m-gpu", label: "gpu-box", target: "alice@100.64.0.20", session: "default", enabled: true },
    ];
    let listImpl: () => Promise<RemoteAgentListResult> = async () => ({
      ok: true,
      complete: true,
      agents: [
        makeRawAgent({ pane_id: "w1:p1", name: "train-1", agent_status: "working" }),
        makeRawAgent({ pane_id: "w1:p2", name: "eval-1", agent_status: "idle" }),
      ],
    });
    let statusImpl: () => Promise<MachineStatusCheckResult> = async () => ({
      ok: false,
      reachability: "ssh_reachable_herdr_unavailable",
      failureCategory: "ssh_reachable_herdr_unavailable",
      error: "SSH reachable, herdr server not running",
    });

    const runner: RemoteProbeRunner = {
      async listSavedMachines() {
        return saved;
      },
      async verifyHostKey() {
        return { status: "verified", fingerprints: ["SHA256:gpu-key-1"], error: null };
      },
      async listRemoteAgents() {
        return listImpl();
      },
      async checkMachineStatus() {
        return statusImpl();
      },
    };

    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-mac",
        config: makeConfig({
          designatedHubId: "hub-mac",
          hosts: [{ machineId: "m-gpu", workstreamIds: ["ws-ml"], expectedHostKeyFingerprint: "SHA256:gpu-key-1" }],
        }),
        runner,
        now: () => clock,
        rng: () => 0.5, // zero jitter delta
      }),
    );

    // 1. Before first probe: never_probed, null timestamps and inventoryAge.
    await monitor.syncSavedMachines();
    let snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]).toMatchObject({
      machineId: "m-gpu",
      observer: "hub-mac",
      checkType: "none",
      reachability: "never_probed",
      historyState: "never_probed",
      lastAttemptAt: null,
      lastOkAt: null,
      failureCategory: null,
      inventoryAge: null,
      stale: false,
    });

    // 2. First complete successful enumeration.
    const tOk1 = clock;
    monitor.probeDueHosts(true);
    await monitor.waitForIdle();
    snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]).toMatchObject({
      observer: "hub-mac",
      checkType: "ssh_host_key_and_herdr_agent_list",
      reachability: "online",
      historyState: "online",
      lastAttemptAt: tOk1,
      lastOkAt: tOk1,
      failureCategory: null,
      inventoryAge: 0,
      stale: false,
      enumerationComplete: true,
      hostKeyStatus: "verified",
      hostKeyFingerprint: "SHA256:gpu-key-1",
      agentCount: 2,
      staleAgentCount: 0,
    });
    expect(snap.agents.map((a) => a.paneId)).toEqual(["w1:p1", "w1:p2"]);
    const firstSeenP1 = snap.agents[0]!.firstSeenAt;

    // 3. Timeout on probe 2: retains both previously seen agents as stale with accurate age!
    clock += 45_000;
    listImpl = async () => ({
      ok: false,
      complete: false,
      failureCategory: "timeout",
      reachability: "transport_unreachable",
      error: "remote probe timed out after 2000 ms",
    });
    monitor.probeDueHosts(true);
    await monitor.waitForIdle();
    snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]).toMatchObject({
      reachability: "transport_unreachable",
      historyState: "previously_online",
      lastAttemptAt: clock,
      lastOkAt: tOk1,
      failureCategory: "timeout",
      inventoryAge: 45_000,
      stale: true,
      enumerationComplete: false,
      consecutiveFailures: 1,
      agentCount: 2,
      staleAgentCount: 2,
    });
    expect(snap.agents.map((a) => a.paneId)).toEqual(["w1:p1", "w1:p2"]);
    expect(snap.agents.every((a) => a.stale && a.inventoryAge === 45_000)).toBe(true);
    expect(snap.machines[0]!.reachability).not.toBe("down_confirmed");

    // 4. Partial/truncated read on probe 3: STILL retains stale rows without deleting disappeared agents!
    clock += 15_000;
    listImpl = async () => parseRemoteAgentListPayload('{"result":{"agents":[{"pane_id":"w1:p1"');
    monitor.probeDueHosts(true);
    await monitor.waitForIdle();
    snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]).toMatchObject({
      reachability: "ssh_reachable_herdr_unavailable",
      historyState: "previously_online",
      lastOkAt: tOk1,
      failureCategory: "partial_enumeration",
      inventoryAge: 60_000,
      stale: true,
      enumerationComplete: false,
      consecutiveFailures: 2,
      agentCount: 2,
    });

    // 5. Ambiguous agent list error refined by `herdr machine status` -> ssh_reachable_herdr_unavailable.
    clock += 15_000;
    listImpl = async () => ({
      ok: false,
      complete: false,
      failureCategory: "probe_error",
      reachability: "transport_unreachable",
      error: "exit status 1",
      needsStatusCheck: true,
    });
    monitor.probeDueHosts(true);
    await monitor.waitForIdle();
    snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]).toMatchObject({
      checkType: "herdr_machine_status",
      reachability: "ssh_reachable_herdr_unavailable",
      failureCategory: "ssh_reachable_herdr_unavailable",
      historyState: "previously_online",
      agentCount: 2,
      stale: true,
    });

    // 6. Recovery with complete enumeration: w1:p2 disappeared, w1:p3 appeared, w1:p1 survived (preserves firstSeenAt!).
    clock += 20_000;
    const tRecovery = clock;
    listImpl = async () => ({
      ok: true,
      complete: true,
      agents: [
        makeRawAgent({ pane_id: "w1:p1", name: "train-1", agent_status: "done" }),
        makeRawAgent({ pane_id: "w1:p3", name: "report-1", agent_status: "idle" }),
      ],
    });
    monitor.probeDueHosts(true);
    await monitor.waitForIdle();
    snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]).toMatchObject({
      reachability: "online",
      historyState: "online",
      lastAttemptAt: tRecovery,
      lastOkAt: tRecovery,
      failureCategory: null,
      lastError: null,
      inventoryAge: 0,
      stale: false,
      enumerationComplete: true,
      consecutiveFailures: 0,
      nextProbeAt: tRecovery + 30_000,
      agentCount: 2,
      staleAgentCount: 0,
    });
    expect(snap.agents.map((a) => a.paneId)).toEqual(["w1:p1", "w1:p3"]);
    expect(snap.agents[0]!.firstSeenAt).toBe(firstSeenP1);
    expect(snap.agents[0]!.lastSeenAt).toBe(tRecovery);
    expect(snap.agents[1]!.firstSeenAt).toBe(tRecovery);

    // 7. Complete successful enumeration with zero agents DOES reconcile disappeared agents to [].
    clock += 30_000;
    listImpl = async () => ({ ok: true, complete: true, agents: [] });
    monitor.probeDueHosts(true);
    await monitor.waitForIdle();
    snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]!.reachability).toBe("online");
    expect(snap.machines[0]!.agentCount).toBe(0);
    expect(snap.agents).toEqual([]);
  });

  it("fails closed on unverified or changed host keys without enumerating remote agents", async () => {
    let clock = 1_700_000_000_000;
    const saved: SavedHerdrMachine[] = [
      { id: "m-unverified", label: "new-host", target: "user@100.64.0.30", session: "default", enabled: true },
      { id: "m-rot", label: "rotating-host", target: "user@100.64.0.31", session: "default", enabled: true },
    ];
    let rotKey = "SHA256:key-v1";
    const enumerated: string[] = [];

    const runner: RemoteProbeRunner = {
      async listSavedMachines() {
        return saved;
      },
      async verifyHostKey(m): Promise<HostKeyCheckResult> {
        if (m.id === "m-unverified") {
          return { status: "unverified", fingerprints: [], error: "not found in known_hosts" };
        }
        return { status: "verified", fingerprints: [rotKey], error: null };
      },
      async listRemoteAgents(m) {
        enumerated.push(m.id);
        return { ok: true, complete: true, agents: [makeRawAgent({ pane_id: "w1:p1" })] };
      },
    };

    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-1",
        config: makeConfig({
          hosts: [
            { machineId: "m-unverified", workstreamIds: ["ws-1"] },
            { machineId: "m-rot", workstreamIds: ["ws-1"] },
          ],
        }),
        runner,
        now: () => clock,
      }),
    );

    // Probe 1: m-unverified fails closed (never enumerated); m-rot verifies SHA256:key-v1 and enumerates.
    let snap = await monitor.probeNow();
    expect(enumerated).toEqual(["m-rot"]);
    const unv = snap.machines.find((m) => m.machineId === "m-unverified")!;
    expect(unv).toMatchObject({
      reachability: "host_key_error",
      historyState: "never_online",
      failureCategory: "host_key_unverified",
      hostKeyStatus: "unverified",
      lastOkAt: null,
    });
    const rot = snap.machines.find((m) => m.machineId === "m-rot")!;
    expect(rot).toMatchObject({
      reachability: "online",
      hostKeyStatus: "verified",
      hostKeyFingerprint: "SHA256:key-v1",
      agentCount: 1,
    });

    // Probe 2: host key unexpectedly changes on m-rot -> fails closed, does NOT enumerate, retains stale row!
    clock += 35_000;
    rotKey = "SHA256:key-evil-v2";
    snap = await monitor.probeNow();
    expect(enumerated).toEqual(["m-rot"]); // still only 1 call!
    const rotAfter = snap.machines.find((m) => m.machineId === "m-rot")!;
    expect(rotAfter).toMatchObject({
      reachability: "host_key_error",
      historyState: "previously_online",
      failureCategory: "host_key_changed",
      hostKeyStatus: "changed",
      stale: true,
      agentCount: 1,
    });
    expect(snap.agents.filter((a) => a.machineId === "m-rot")[0]!.stale).toBe(true);
  });
});

describe("M4a saved machine lifecycle (rename, disable, remove, re-add) and single operating hub", () => {
  it("handles rename, disable, removal, and re-addition explicitly", async () => {
    let clock = 1_700_000_000_000;
    let saved: SavedHerdrMachine[] = [
      { id: "m-life", label: "lab-old", target: "user@100.64.0.50", session: "default", enabled: true },
    ];
    let probeCalls = 0;

    const runner: RemoteProbeRunner = {
      async listSavedMachines() {
        return saved.map((m) => ({ ...m }));
      },
      async verifyHostKey() {
        return { status: "verified", fingerprints: ["SHA256:lab-fp"], error: null };
      },
      async listRemoteAgents() {
        probeCalls++;
        return { ok: true, complete: true, agents: [makeRawAgent({ pane_id: "w2:p1", name: "runner" })] };
      },
    };

    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-a",
        config: makeConfig({
          designatedHubId: "hub-a",
          hosts: [{ machineId: "m-life", workstreamIds: ["ws-research"] }],
        }),
        runner,
        now: () => clock,
      }),
    );

    // 1. Online initially.
    let snap = await monitor.probeNow();
    expect(probeCalls).toBe(1);
    const initialFirstSeen = snap.agents[0]!.firstSeenAt;
    const initialQid = snap.agents[0]!.qualifiedId;

    // 2. Rename in herdr (`lab-old` -> `lab-east`, same machineId): preserves key, workstreamIds, lastOkAt, firstSeenAt.
    clock += 10_000;
    saved = [{ id: "m-life", label: "lab-east", target: "user@100.64.0.50", session: "default", enabled: true }];
    await monitor.syncSavedMachines();
    snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]).toMatchObject({
      machineId: "m-life",
      label: "lab-east",
      previousLabel: "lab-old",
      renamedAt: clock,
      workstreamIds: ["ws-research"],
      reachability: "online",
      hostKeyFingerprint: "SHA256:lab-fp",
    });
    expect(snap.agents[0]!.qualifiedId).toBe(initialQid);
    expect(snap.agents[0]!.machineLabel).toBe("lab-east");
    expect(snap.agents[0]!.firstSeenAt).toBe(initialFirstSeen);

    // 3. Disable in herdr (`enabled: false`): stops probing and marks disabled.
    clock += 10_000;
    saved = [{ id: "m-life", label: "lab-east", target: "user@100.64.0.50", session: "default", enabled: false }];
    snap = await monitor.probeNow();
    expect(probeCalls).toBe(1); // no probe run while disabled
    expect(snap.machines[0]).toMatchObject({
      lifecycleState: "disabled",
      reachability: "disabled",
      enabled: false,
      stale: true,
    });

    // 4. Remove from herdr saved machines: transitions to removed, clears ghost live agents, stops probing.
    clock += 10_000;
    saved = [];
    snap = await monitor.probeNow();
    expect(probeCalls).toBe(1);
    expect(snap.machines[0]).toMatchObject({
      machineId: "m-life",
      lifecycleState: "removed",
      reachability: "removed",
      removedAt: clock,
      agentCount: 0,
    });
    expect(snap.agents).toEqual([]);

    // 5. Re-add machine: transitions back to active and recovers cleanly!
    clock += 10_000;
    saved = [{ id: "m-life", label: "lab-east", target: "user@100.64.0.50", session: "default", enabled: true }];
    await monitor.syncSavedMachines();
    expect(monitor.getSnapshot(clock).machines[0]).toMatchObject({
      lifecycleState: "active",
      reachability: "never_probed",
      removedAt: null,
    });
    snap = await monitor.probeNow();
    expect(probeCalls).toBe(2);
    expect(snap.machines[0]!.reachability).toBe("online");
    expect(snap.agents).toHaveLength(1);

    // 6. Target destination changes for the same machineId: invalidates old host-key baseline, observation, age, and agents.
    clock += 10_000;
    saved = [{ id: "m-life", label: "lab-east", target: "user@100.64.0.99", session: "default", enabled: true }];
    await monitor.syncSavedMachines();
    const afterRetarget = monitor.getSnapshot(clock);
    expect(afterRetarget.machines[0]).toMatchObject({
      target: "user@100.64.0.99",
      reachability: "never_probed",
      historyState: "never_probed",
      lastOkAt: null,
      lastAttemptAt: null,
      inventoryAge: null,
      enumerationComplete: false,
      agentCount: 0,
      hostKeyFingerprint: null,
      trustedHostKeyFingerprint: null,
      observedHostKeyFingerprint: null,
      hostKeyStatus: "unverified",
    });
    expect(afterRetarget.agents).toEqual([]);
  });

  it("enforces single operating hub designation (standby hub executes zero remote probes)", async () => {
    let listCalls = 0;
    let probeCalls = 0;
    const runner: RemoteProbeRunner = {
      async listSavedMachines() {
        listCalls++;
        return [{ id: "m1", label: "gpu", target: "user@100.64.0.1", session: "default", enabled: true }];
      },
      async verifyHostKey() {
        return { status: "verified", fingerprints: ["SHA256:ok"], error: null };
      },
      async listRemoteAgents() {
        probeCalls++;
        return { ok: true, complete: true, agents: [] };
      },
    };

    const standby = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "laptop-backup",
        config: makeConfig({
          designatedHubId: "studio-primary",
          hosts: [{ machineId: "m1", workstreamIds: ["ws-1"] }],
        }),
        runner,
      }),
    );

    const snap = await standby.probeNow();
    expect(snap.hub).toMatchObject({
      observer: "laptop-backup",
      designatedHubId: "studio-primary",
      role: "standby",
    });
    expect(snap.hub.note).toMatch(/studio-primary/);
    expect(listCalls).toBe(0);
    expect(probeCalls).toBe(0);
  });
});

describe("M4a bounded async concurrency, single-flight per host, timeout guard, and backoff/jitter", () => {
  it("caps global concurrency, allows at most 1 in-flight probe per host, and keeps getSnapshot non-blocking", async () => {
    const saved: SavedHerdrMachine[] = Array.from({ length: 6 }, (_, i) => ({
      id: `m-${i + 1}`,
      label: `host-${i + 1}`,
      target: `user@100.64.0.${i + 1}`,
      session: "default",
      enabled: true,
    }));

    let currentInFlight = 0;
    let peakInFlight = 0;
    const callsPerHost = new Map<string, number>();
    const resolvers = new Map<string, () => void>();

    const runner: RemoteProbeRunner = {
      async listSavedMachines() {
        return saved;
      },
      async verifyHostKey(m) {
        return { status: "verified", fingerprints: [`SHA256:${m.id}`], error: null };
      },
      listRemoteAgents(m) {
        currentInFlight++;
        peakInFlight = Math.max(peakInFlight, currentInFlight);
        callsPerHost.set(m.id, (callsPerHost.get(m.id) ?? 0) + 1);
        return new Promise((resolve) => {
          resolvers.set(m.id, () => {
            currentInFlight--;
            resolve({ ok: true, complete: true, agents: [makeRawAgent({ pane_id: "w1:p1" })] });
          });
        });
      },
    };

    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-main",
        config: makeConfig({
          monitorUnassociatedSavedMachines: true,
          polling: {
            ...DEFAULT_REMOTE_PROBE_TUNING,
            maxConcurrency: 2,
            timeoutMs: 5_000,
          },
        }),
        runner,
      }),
    );

    await monitor.syncSavedMachines();
    monitor.probeDueHosts(true);
    // Attempting a duplicate trigger while probes are still in flight must NOT start a second probe for any host!
    expect(monitor.probeDueHosts(true)).toBe(0);

    // Wait a microtask tick for verifyHostKey -> listRemoteAgents to enter in-flight state.
    await new Promise((r) => setTimeout(r, 15));
    expect(peakInFlight).toBeLessThanOrEqual(2);
    expect(currentInFlight).toBe(2);

    // getSnapshot() is synchronous and non-blocking even while probes are suspended!
    const midSnap = monitor.getSnapshot();
    expect(midSnap.machines.filter((m) => m.inFlight)).toHaveLength(2);

    // Drain all 6 hosts cleanly.
    while (resolvers.size > 0 || monitor.getSnapshot().machines.some((m) => m.inFlight)) {
      for (const [id, done] of [...resolvers.entries()]) {
        resolvers.delete(id);
        done();
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    await monitor.waitForIdle();

    expect(peakInFlight).toBe(2);
    for (const m of saved) {
      expect(callsPerHost.get(m.id)).toBe(1);
    }
    expect(monitor.getSnapshot().machines.every((m) => m.reachability === "online")).toBe(true);
  });

  it("enforces per-host timeout on hung probes and applies bounded exponential backoff with jitter", async () => {
    let clock = 1_700_000_000_000;
    const saved: SavedHerdrMachine[] = [
      { id: "m-hang", label: "hang-box", target: "user@100.64.0.99", session: "default", enabled: true },
    ];
    let abortedSeen = false;

    const runner: RemoteProbeRunner = {
      async listSavedMachines() {
        return saved;
      },
      async verifyHostKey() {
        return { status: "verified", fingerprints: ["SHA256:hang"], error: null };
      },
      listRemoteAgents(_m, opts) {
        return new Promise((_resolve) => {
          opts.signal?.addEventListener("abort", () => {
            abortedSeen = true;
          });
        });
      },
    };

    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-main",
        config: makeConfig({
          hosts: [{ machineId: "m-hang", workstreamIds: ["ws-1"] }],
          polling: {
            ...DEFAULT_REMOTE_PROBE_TUNING,
            timeoutMs: 60, // short real timeout for fast test
            baseBackoffMs: 10_000,
            maxBackoffMs: 30_000,
            jitterRatio: 0.2,
          },
        }),
        runner,
        now: () => clock,
        rng: () => 0.75, // +0.5 * jitterRatio = +10%
      }),
    );

    await monitor.syncSavedMachines();
    monitor.probeDueHosts(true);
    await monitor.waitForIdle();

    expect(abortedSeen).toBe(true);
    const snap1 = monitor.getSnapshot(clock);
    expect(snap1.machines[0]).toMatchObject({
      reachability: "transport_unreachable",
      failureCategory: "timeout",
      consecutiveFailures: 1,
      nextProbeAt: clock + 11_000, // 10_000 * (1 + 0.1)
    });

    // Not due yet before nextProbeAt.
    clock += 5_000;
    expect(monitor.probeDueHosts(false)).toBe(0);

    // Deterministic backoff formula check (caps at maxBackoffMs).
    expect(computeBackoffDelayMs(1, 10_000, 30_000, 0.2, () => 0.5)).toBe(10_000);
    expect(computeBackoffDelayMs(2, 10_000, 30_000, 0.2, () => 0.5)).toBe(20_000);
    expect(computeBackoffDelayMs(3, 10_000, 30_000, 0.2, () => 0.5)).toBe(30_000);
    expect(computeBackoffDelayMs(5, 10_000, 30_000, 0.2, () => 0.0)).toBe(24_000);
    expect(computeBackoffDelayMs(5, 10_000, 30_000, 0.2, () => 1.0)).toBe(36_000);
  });
});

describe("M4a read-only HTTP route, SSE signature stability, and read-only UI component", () => {
  it("serves GET /api/remote-inventory with optional workstreamId filter and rejects writes with 405", async () => {
    let clock = 1_700_000_000_000;
    const saved: SavedHerdrMachine[] = [
      { id: "m1", label: "gpu-1", target: "user@100.64.0.1", session: "default", enabled: true },
      { id: "m2", label: "gpu-2", target: "user@100.64.0.2", session: "default", enabled: true },
    ];
    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-1",
        config: makeConfig({
          hosts: [
            { machineId: "m1", workstreamIds: ["ws-a"] },
            { machineId: "m2", workstreamIds: ["ws-b"] },
          ],
        }),
        runner: {
          async listSavedMachines() {
            return saved;
          },
          async verifyHostKey(m) {
            return { status: "verified", fingerprints: [`SHA256:${m.id}`], error: null };
          },
          async listRemoteAgents(m) {
            return { ok: true, complete: true, agents: [makeRawAgent({ pane_id: "w1:p1", name: `agent-${m.id}` })] };
          },
        },
        now: () => clock,
      }),
    );

    const full = await monitor.probeNow();
    const filtered = filterRemoteInventoryByWorkstream(full, "ws-a");
    expect(filtered.machines.map((m) => m.machineId)).toEqual(["m1"]);
    expect(filtered.agents.map((a) => a.machineId)).toEqual(["m1"]);

    // SSE signature stays identical when only `now` / `inventoryAge` advances (prevents 5s SSE spam).
    const sig1 = JSON.stringify(remoteInventorySignature(monitor.getSnapshot(clock)));
    const sig2 = JSON.stringify(remoteInventorySignature(monitor.getSnapshot(clock + 10_000)));
    expect(sig1).toBe(sig2);

    // Direct route checks.
    const responses: { status: number; body: unknown }[] = [];
    const fakeReq = {} as http.IncomingMessage;
    const fakeRes = {} as http.ServerResponse;
    const ctx = {
      getInventory: () => monitor.getSnapshot(clock),
      sendJson: (_res: http.ServerResponse, status: number, body: unknown) => {
        responses.push({ status, body });
      },
    };

    expect(handleRemoteInventoryRoute(ctx, fakeReq, fakeRes, new URL("http://127.0.0.1:7777/api/other"), "GET")).toBe(false);
    expect(handleRemoteInventoryRoute(ctx, fakeReq, fakeRes, new URL("http://127.0.0.1:7777/api/remote-inventory"), "GET")).toBe(true);
    expect(
      handleRemoteInventoryRoute(ctx, fakeReq, fakeRes, new URL("http://127.0.0.1:7777/api/remote-inventory?workstreamId=ws-b"), "GET"),
    ).toBe(true);
    expect(handleRemoteInventoryRoute(ctx, fakeReq, fakeRes, new URL("http://127.0.0.1:7777/api/remote-inventory"), "POST")).toBe(true);

    expect(responses[0]!.status).toBe(200);
    expect((responses[0]!.body as typeof full).machines).toHaveLength(2);
    expect(responses[1]!.status).toBe(200);
    expect((responses[1]!.body as typeof full).machines.map((m) => m.machineId)).toEqual(["m2"]);
    expect(responses[2]!.status).toBe(405);
  });

  it("renders RemoteHosts as read-only plain text with zero steering buttons and omits itself when unconfigured", async () => {
    const emptyHtml = renderToStaticMarkup(
      React.createElement(RemoteHosts, { inventory: undefined, workstreams: [], now: 1_700_000_000_000 }),
    );
    expect(emptyHtml).toBe("");

    let clock = 1_700_000_000_000;
    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-ui",
        config: makeConfig({ hosts: [{ machineId: "m-ui", workstreamIds: ["ws-1"] }] }),
        runner: {
          async listSavedMachines() {
            return [{ id: "m-ui", label: "gpu-ui", target: "alice@100.64.0.77", session: "default", enabled: true }];
          },
          async verifyHostKey() {
            return { status: "verified", fingerprints: ["SHA256:ui"], error: null };
          },
          async listRemoteAgents() {
            return {
              ok: true,
              complete: true,
              agents: [makeRawAgent({ pane_id: "w1:p1", name: "<script>alert(1)</script>" })],
            };
          },
        },
        now: () => clock,
      }),
    );

    const inv = await monitor.probeNow();
    const html = renderToStaticMarkup(
      React.createElement(RemoteHosts, {
        inventory: inv,
        workstreams: [{ id: "ws-1", name: "Training", mainId: null, threadIds: [] }],
        now: clock,
      }),
    );
    expect(html).toContain("Remote hosts");
    expect(html).toContain("read-only");
    expect(html).toContain("gpu-ui");
    expect(html).toContain("Training");
    expect(html).toContain(REACHABILITY_LABEL.online);
    // Plain-text escaping and strictly zero interactive steering buttons.
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<button");
    expect(formatInventoryAge(null)).toBe("no successful scan yet");
    expect(formatInventoryAge(125_000)).toBe("2m old");
  });
});

describe("M4a review regressions: destination retargeting, session change, remove/re-add, and stale in-flight rejection", () => {
  it("invalidates observation/age/agents on retarget (A -> B) and does not let B inherit A on first failure, while preserving stale rows on same-host transient failure", async () => {
    let clock = 1_700_000_000_000;
    let saved: SavedHerdrMachine[] = [
      { id: "m-swap", label: "box", target: "alice@100.64.0.10", session: "default", enabled: true },
    ];
    let failNext = false;

    const runner: RemoteProbeRunner = {
      async listSavedMachines() {
        return saved.map((m) => ({ ...m }));
      },
      async verifyHostKey(m) {
        return { status: "verified", fingerprints: [`SHA256:fp-${m.target}`], error: null, policyEnforceable: true };
      },
      async listRemoteAgents(m) {
        if (failNext) {
          return {
            ok: false,
            complete: false,
            failureCategory: "timeout",
            reachability: "transport_unreachable",
            error: `timeout probing ${m.target}`,
            policyEnforced: true,
          };
        }
        return {
          ok: true,
          complete: true,
          agents: [makeRawAgent({ pane_id: "w1:p1", name: `pane-on-${m.target}` })],
          policyEnforced: true,
        };
      },
    };

    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-main",
        config: makeConfig({ hosts: [{ machineId: "m-swap", workstreamIds: ["ws-1"] }] }),
        runner,
        now: () => clock,
      }),
    );

    // 1. Host A comes online with one A-only pane.
    let snap = await monitor.probeNow();
    expect(snap.machines[0]).toMatchObject({
      target: "alice@100.64.0.10",
      reachability: "online",
      historyState: "online",
      lastOkAt: clock,
      agentCount: 1,
      stale: false,
    });
    expect(snap.agents.map((a) => a.title)).toEqual(["pane-on-alice@100.64.0.10"]);

    // 2. Transient error on the SAME destination A preserves A's stale inventory.
    clock += 15_000;
    failNext = true;
    snap = await monitor.probeNow();
    expect(snap.machines[0]).toMatchObject({
      reachability: "transport_unreachable",
      historyState: "previously_online",
      stale: true,
      agentCount: 1,
      inventoryAge: 15_000,
    });
    expect(snap.agents.map((a) => a.title)).toEqual(["pane-on-alice@100.64.0.10"]);

    // Recover A before retargeting to B.
    clock += 15_000;
    failNext = false;
    snap = await monitor.probeNow();
    expect(snap.machines[0]!.reachability).toBe("online");
    expect(snap.agents.map((a) => a.title)).toEqual(["pane-on-alice@100.64.0.10"]);

    // 3. Retarget saved profile from A -> B: syncSavedMachines ALONE must NOT report B online or carry A's pane!
    clock += 5_000;
    saved = [{ id: "m-swap", label: "box", target: "alice@100.64.0.20", session: "default", enabled: true }];
    await monitor.syncSavedMachines();
    snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]).toMatchObject({
      target: "alice@100.64.0.20",
      reachability: "never_probed",
      historyState: "never_probed",
      checkType: "none",
      lastAttemptAt: null,
      lastOkAt: null,
      inventoryAge: null,
      stale: false,
      enumerationComplete: false,
      agentCount: 0,
      staleAgentCount: 0,
      trustedHostKeyFingerprint: null,
      observedHostKeyFingerprint: null,
      hostKeyFingerprint: null,
      hostKeyStatus: "unverified",
    });
    expect(snap.agents).toEqual([]);

    // 4. B fails its first probe: B must be never_online with zero agents (must NOT inherit A's pane or lastOkAt!).
    clock += 5_000;
    failNext = true;
    monitor.probeDueHosts(true);
    await monitor.waitForIdle();
    snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]).toMatchObject({
      target: "alice@100.64.0.20",
      reachability: "transport_unreachable",
      historyState: "never_online",
      lastAttemptAt: clock,
      lastOkAt: null,
      inventoryAge: null,
      stale: false,
      agentCount: 0,
    });
    expect(snap.agents).toEqual([]);
  });

  it("invalidates observation/age/agents when remote session changes on the same host and on remove -> re-add", async () => {
    let clock = 1_700_000_000_000;
    let saved: SavedHerdrMachine[] = [
      { id: "m-sess", label: "gpu", target: "alice@100.64.0.30", session: "default", enabled: true },
    ];
    let failProbe = false;

    const runner: RemoteProbeRunner = {
      async listSavedMachines() {
        return saved.map((m) => ({ ...m }));
      },
      async verifyHostKey() {
        return { status: "verified", fingerprints: ["SHA256:same-host-key"], error: null, policyEnforceable: true };
      },
      async listRemoteAgents(m) {
        if (failProbe) {
          return {
            ok: false,
            complete: false,
            failureCategory: "ssh_reachable_herdr_unavailable",
            reachability: "ssh_reachable_herdr_unavailable",
            error: `session ${m.session} not running`,
            policyEnforced: true,
          };
        }
        return {
          ok: true,
          complete: true,
          agents: [makeRawAgent({ pane_id: "w1:p1", name: `sess-${m.session}` })],
          policyEnforced: true,
        };
      },
    };

    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-main",
        config: makeConfig({ hosts: [{ machineId: "m-sess", workstreamIds: ["ws-1"] }] }),
        runner,
        now: () => clock,
      }),
    );

    // Online on session "default".
    let snap = await monitor.probeNow();
    expect(snap.machines[0]!.reachability).toBe("online");
    expect(snap.machines[0]!.trustedHostKeyFingerprint).toBe("SHA256:same-host-key");
    expect(snap.agents.map((a) => a.title)).toEqual(["sess-default"]);

    // Change remote session to "exp-2" on the SAME target: clears old session panes/age/online status, keeps host key trust!
    clock += 10_000;
    saved = [{ id: "m-sess", label: "gpu", target: "alice@100.64.0.30", session: "exp-2", enabled: true }];
    await monitor.syncSavedMachines();
    snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]).toMatchObject({
      session: "exp-2",
      reachability: "never_probed",
      historyState: "never_probed",
      lastOkAt: null,
      lastAttemptAt: null,
      inventoryAge: null,
      agentCount: 0,
      trustedHostKeyFingerprint: "SHA256:same-host-key",
    });
    expect(snap.agents).toEqual([]);

    // First probe of new session fails: must NOT inherit "sess-default" pane or previously_online!
    clock += 5_000;
    failProbe = true;
    monitor.probeDueHosts(true);
    await monitor.waitForIdle();
    snap = monitor.getSnapshot(clock);
    expect(snap.machines[0]).toMatchObject({
      reachability: "ssh_reachable_herdr_unavailable",
      historyState: "never_online",
      lastOkAt: null,
      inventoryAge: null,
      agentCount: 0,
    });
    expect(snap.agents).toEqual([]);

    // Succeed on exp-2, then remove and re-add: re-add starts completely fresh (never_probed, null lastOkAt/trust).
    clock += 5_000;
    failProbe = false;
    await monitor.probeNow();
    expect(monitor.getSnapshot(clock).machines[0]!.reachability).toBe("online");

    clock += 5_000;
    saved = [];
    await monitor.syncSavedMachines();
    expect(monitor.getSnapshot(clock).machines[0]!.lifecycleState).toBe("removed");

    clock += 5_000;
    saved = [{ id: "m-sess", label: "gpu", target: "alice@100.64.0.30", session: "exp-2", enabled: true }];
    await monitor.syncSavedMachines();
    expect(monitor.getSnapshot(clock).machines[0]).toMatchObject({
      lifecycleState: "active",
      reachability: "never_probed",
      historyState: "never_probed",
      lastOkAt: null,
      lastAttemptAt: null,
      inventoryAge: null,
      trustedHostKeyFingerprint: null,
      observedHostKeyFingerprint: null,
      hostKeyStatus: "unverified",
      agentCount: 0,
    });

    // Failing first probe after re-add reports never_online with zero panes.
    clock += 5_000;
    failProbe = true;
    monitor.probeDueHosts(true);
    await monitor.waitForIdle();
    expect(monitor.getSnapshot(clock).machines[0]).toMatchObject({
      historyState: "never_online",
      lastOkAt: null,
      agentCount: 0,
    });
  });

  it("rejects stale in-flight completions when a host is retargeted mid-probe (even if the old runner resolves late)", async () => {
    let clock = 1_700_000_000_000;
    let saved: SavedHerdrMachine[] = [
      { id: "m-race", label: "race", target: "alice@100.64.0.61", session: "default", enabled: true },
    ];
    let resolveHostA!: (res: RemoteAgentListResult) => void;
    const startedTargets: string[] = [];

    const runner: RemoteProbeRunner = {
      async listSavedMachines() {
        return saved.map((m) => ({ ...m }));
      },
      async verifyHostKey(m) {
        return { status: "verified", fingerprints: [`SHA256:fp-${m.target}`], error: null, policyEnforceable: true };
      },
      listRemoteAgents(m) {
        startedTargets.push(m.target);
        if (m.target === "alice@100.64.0.61") {
          // Deliberately ignores AbortSignal to verify monitor rejects late completions!
          return new Promise<RemoteAgentListResult>((resolve) => {
            resolveHostA = resolve;
          });
        }
        return Promise.resolve({
          ok: true,
          complete: true,
          agents: [makeRawAgent({ pane_id: "w9:p9", name: "b-only-pane" })],
          policyEnforced: true,
        });
      },
    };

    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-main",
        config: makeConfig({ hosts: [{ machineId: "m-race", workstreamIds: ["ws-1"] }] }),
        runner,
        now: () => clock,
      }),
    );

    await monitor.syncSavedMachines();
    monitor.probeDueHosts(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(startedTargets).toEqual(["alice@100.64.0.61"]);

    // Retarget to B while A's probe is still suspended.
    clock += 2_000;
    saved = [{ id: "m-race", label: "race", target: "alice@100.64.0.62", session: "default", enabled: true }];
    await monitor.syncSavedMachines();
    await monitor.waitForIdle();

    // Late resolution from A arrives AFTER retarget to B: MUST be ignored!
    resolveHostA({
      ok: true,
      complete: true,
      agents: [makeRawAgent({ pane_id: "w1:p1", name: "stale-a-pane" })],
      policyEnforced: true,
    });
    await new Promise((r) => setTimeout(r, 15));

    const snapAfterLateA = monitor.getSnapshot(clock);
    expect(snapAfterLateA.machines[0]).toMatchObject({
      target: "alice@100.64.0.62",
      reachability: "never_probed",
      historyState: "never_probed",
      lastOkAt: null,
      agentCount: 0,
      trustedHostKeyFingerprint: null,
    });
    expect(snapAfterLateA.agents).toEqual([]);

    // Probing B now succeeds cleanly with B-only inventory.
    clock += 2_000;
    const snapB = await monitor.probeNow();
    expect(snapB.machines[0]).toMatchObject({
      target: "alice@100.64.0.62",
      reachability: "online",
      trustedHostKeyFingerprint: "SHA256:fp-alice@100.64.0.62",
      agentCount: 1,
    });
    expect(snapB.agents.map((a) => a.title)).toEqual(["b-only-pane"]);
  });
});

describe("M4a review regressions: trusted vs observed host keys and transport policy enforcement", () => {
  it("never promotes a rejected host key to the trusted baseline on subsequent probes", async () => {
    let clock = 1_700_000_000_000;
    const saved: SavedHerdrMachine[] = [
      { id: "m-pin", label: "pin-box", target: "alice@100.64.0.70", session: "default", enabled: true },
    ];
    let currentKey = "SHA256:trusted-good-key";
    const enumeratedPins: (string | null | undefined)[] = [];

    const runner: RemoteProbeRunner = {
      async listSavedMachines() {
        return saved;
      },
      async verifyHostKey() {
        return { status: "verified", fingerprints: [currentKey], error: null, policyEnforceable: true };
      },
      async listRemoteAgents(_m, opts) {
        enumeratedPins.push(opts.pinnedFingerprint);
        return { ok: true, complete: true, agents: [makeRawAgent({ pane_id: "w1:p1" })], policyEnforced: true };
      },
    };

    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-1",
        config: makeConfig({ hosts: [{ machineId: "m-pin", workstreamIds: ["ws-1"] }] }),
        runner,
        now: () => clock,
      }),
    );

    // Probe 1 establishes trusted baseline SHA256:trusted-good-key.
    let snap = await monitor.probeNow();
    expect(enumeratedPins).toEqual(["SHA256:trusted-good-key"]);
    expect(snap.machines[0]).toMatchObject({
      reachability: "online",
      hostKeyStatus: "verified",
      hostKeyFingerprint: "SHA256:trusted-good-key",
      trustedHostKeyFingerprint: "SHA256:trusted-good-key",
      observedHostKeyFingerprint: "SHA256:trusted-good-key",
    });

    // Probe 2 observes evil key -> rejected; trusted baseline stays SHA256:trusted-good-key!
    clock += 35_000;
    currentKey = "SHA256:evil-mitm-key";
    snap = await monitor.probeNow();
    expect(enumeratedPins).toEqual(["SHA256:trusted-good-key"]); // NOT enumerated on probe 2
    expect(snap.machines[0]).toMatchObject({
      reachability: "host_key_error",
      failureCategory: "host_key_changed",
      hostKeyStatus: "changed",
      hostKeyFingerprint: "SHA256:trusted-good-key",
      trustedHostKeyFingerprint: "SHA256:trusted-good-key",
      observedHostKeyFingerprint: "SHA256:evil-mitm-key",
      stale: true,
      agentCount: 1,
    });

    // Probe 3 STILL observes evil key -> MUST STILL REJECT (rejected key did NOT become baseline!).
    clock += 35_000;
    snap = await monitor.probeNow();
    expect(enumeratedPins).toEqual(["SHA256:trusted-good-key"]); // STILL NOT enumerated on probe 3!
    expect(snap.machines[0]).toMatchObject({
      reachability: "host_key_error",
      failureCategory: "host_key_changed",
      hostKeyStatus: "changed",
      trustedHostKeyFingerprint: "SHA256:trusted-good-key",
      observedHostKeyFingerprint: "SHA256:evil-mitm-key",
      consecutiveFailures: 2,
      stale: true,
    });

    // Probe 4 restores legitimate key -> passes verification with trusted pin and recovers!
    clock += 35_000;
    currentKey = "SHA256:trusted-good-key";
    snap = await monitor.probeNow();
    expect(enumeratedPins).toEqual(["SHA256:trusted-good-key", "SHA256:trusted-good-key"]);
    expect(snap.machines[0]).toMatchObject({
      reachability: "online",
      hostKeyStatus: "verified",
      trustedHostKeyFingerprint: "SHA256:trusted-good-key",
      observedHostKeyFingerprint: "SHA256:trusted-good-key",
      stale: false,
    });
  });

  it("fails closed explicitly when runner reports transport cannot enforce known_hosts/pin policy", async () => {
    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-1",
        config: makeConfig({ hosts: [{ machineId: "m-unenforced", workstreamIds: ["ws-1"] }] }),
        runner: {
          async listSavedMachines() {
            return [{ id: "m-unenforced", label: "unenforced", target: "alice@100.64.0.80", session: "default", enabled: true }];
          },
          async verifyHostKey() {
            return {
              status: "verified",
              fingerprints: ["SHA256:fp-1"],
              error: "transport cannot enforce custom knownHostsFile",
              policyEnforceable: false,
            };
          },
          async listRemoteAgents() {
            throw new Error("listRemoteAgents must not be called when policyEnforceable is false");
          },
        },
      }),
    );

    const snap = await monitor.probeNow();
    expect(snap.machines[0]).toMatchObject({
      reachability: "host_key_error",
      failureCategory: "host_key_unverified",
      hostKeyStatus: "unverified",
      trustedHostKeyFingerprint: null,
      agentCount: 0,
    });
  });

  it("enforces exact pinned known_hosts and noninteractive OpenSSH flags on the enumerating connection via local fixtures/fake tools", async () => {
    const dir = makeTempDir();
    // Generate two real temporary Ed25519 keys with local ssh-keygen.
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(dir, "key_a")]);
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(dir, "key_b")]);
    const pubA = fs.readFileSync(path.join(dir, "key_a.pub"), "utf8").trim();
    const pubB = fs.readFileSync(path.join(dir, "key_b.pub"), "utf8").trim();
    const fpA = computeSshKeySha256Fingerprint(pubA.split(/\s+/)[1]!)!;
    const fpB = computeSshKeySha256Fingerprint(pubB.split(/\s+/)[1]!)!;
    expect(fpA).toMatch(/^SHA256:/);
    expect(fpB).toMatch(/^SHA256:/);
    expect(fpA).not.toBe(fpB);

    const fixtureKnownHosts = path.join(dir, "known_hosts");
    fs.writeFileSync(fixtureKnownHosts, `100.64.0.44 ${pubA}\n100.64.0.44 ${pubB}\n`, { mode: 0o600 });

    // Verify parser also excludes @revoked entries.
    const parsedRevoked = selectPinnedKnownHostsEntries(
      parseKnownHostsEntries(`@revoked 100.64.0.44 ${pubB}\n100.64.0.44 ${pubA}\n`),
      null,
    );
    expect(parsedRevoked.observedFingerprints).toEqual([fpA]);
    expect(parsedRevoked.revokedFingerprints).toEqual([fpB]);

    // Verify real local OpenSSH CLI flag precedence overrides inherited config while preserving routing & identity!
    const inheritedSshConfig = path.join(dir, "inherited_ssh_config");
    fs.writeFileSync(
      inheritedSshConfig,
      [
        "Host fixture-alias",
        "  HostName 192.0.2.10",
        "  User alice",
        "  Port 2222",
        "  IdentityFile ~/.ssh/id_ed25519",
        "  ProxyJump bastion.example.invalid",
        "  StrictHostKeyChecking no",
        "  UserKnownHostsFile /dev/null",
        "  KnownHostsCommand /usr/bin/true",
        "  VerifyHostKeyDNS yes",
        "  UpdateHostKeys yes",
        "  LocalForward 127.0.0.1:18080 127.0.0.1:8080",
        "  RemoteForward 127.0.0.1:19090 127.0.0.1:9090",
        "  DynamicForward 127.0.0.1:1080",
        "  PermitLocalCommand yes",
        "  ControlMaster no",
        "  ControlPersist no",
        "  ControlPath ~/.ssh/hijack-%C",
        "  PasswordAuthentication yes",
        "  BatchMode no",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );
    const pinnedArgs = buildPinnedSshArgs("fixture-alias", fixtureKnownHosts, 4_000, "work");
    const sshGArgs = ["-F", inheritedSshConfig, "-G", ...pinnedArgs.slice(0, pinnedArgs.indexOf("--") + 2)];
    const resolvedCfg = execFileSync("ssh", sshGArgs, { encoding: "utf8" });
    // Hardened noninteractive, host-key-pinned, private-multiplexed, and zero-forwarding effective settings:
    expect(resolvedCfg).toMatch(/^batchmode yes$/m);
    expect(resolvedCfg).toMatch(/^stricthostkeychecking true$/m);
    expect(resolvedCfg).toMatch(/^passwordauthentication no$/m);
    expect(resolvedCfg).toMatch(/^kbdinteractiveauthentication no$/m);
    expect(resolvedCfg).toMatch(/^controlmaster auto$/m);
    expect(resolvedCfg).toMatch(/^controlpersist 600$/m);
    expect(resolvedCfg).toContain(`controlpath ${DEFAULT_SSH_CONTROL_DIR}/cm-`);
    expect(resolvedCfg).not.toContain("hijack-");
    expect(resolvedCfg).toMatch(/^globalknownhostsfile none$/m);
    expect(resolvedCfg).toContain(`userknownhostsfile ${fixtureKnownHosts}`);
    expect(resolvedCfg).not.toMatch(/^knownhostscommand /m);
    expect(resolvedCfg).toMatch(/^verifyhostkeydns false$/m);
    expect(resolvedCfg).toMatch(/^updatehostkeys false$/m);
    expect(resolvedCfg).toMatch(/^clearallforwardings yes$/m);
    expect(resolvedCfg).toMatch(/^permitlocalcommand no$/m);
    expect(resolvedCfg).not.toMatch(/^localforward /m);
    expect(resolvedCfg).not.toMatch(/^remoteforward /m);
    expect(resolvedCfg).not.toMatch(/^dynamicforward /m);
    // Supported SSH routing and user identity selection remain intact:
    expect(resolvedCfg).toMatch(/^hostname 192\.0\.2\.10$/m);
    expect(resolvedCfg).toMatch(/^user alice$/m);
    expect(resolvedCfg).toMatch(/^port 2222$/m);
    expect(resolvedCfg).toMatch(/^identityfile ~\/\.ssh\/id_ed25519$/m);
    expect(resolvedCfg).toMatch(/^proxyjump bastion\.example\.invalid$/m);

    // Create fast fake local `herdr` and `ssh` shell executables (zero live remote probes!).
    const fakeHerdr = path.join(dir, "fake-herdr.sh");
    const fakeSsh = path.join(dir, "fake-ssh.sh");
    const sshLogFile = path.join(dir, "ssh-calls.log");
    const sshKhCaptureDir = path.join(dir, "kh-captures");
    const sshControlDir = path.join(dir, "am-ssh");
    fs.mkdirSync(sshKhCaptureDir, { recursive: true });
    const sshModeFile = path.join(dir, "ssh-mode.txt");
    fs.writeFileSync(sshModeFile, "ok", "utf8");

    fs.writeFileSync(
      fakeHerdr,
      `#!/bin/sh
if [ "$1" = "machine" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  printf '%s' '[{"id":"m-local-fixture","label":"fixture-gpu","target":"alice@100.64.0.44","session":"work","enabled":true}]'
  exit 0
fi
echo "unexpected herdr invocation: $*" >&2
exit 2
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      fakeSsh,
      `#!/bin/sh
if [ "$1" = "-G" ]; then
  printf 'hostname 100.64.0.44\\nport 22\\n'
  exit 0
fi
KH_PATH=""
for arg in "$@"; do
  case "$arg" in
    UserKnownHostsFile=*) KH_PATH="\${arg#UserKnownHostsFile=}" ;;
  esac
done
COUNT=0
if [ -f ${JSON.stringify(sshLogFile)} ]; then
  COUNT=$(wc -l < ${JSON.stringify(sshLogFile)} | tr -d ' ')
fi
CAPTURE_FILE=${JSON.stringify(sshKhCaptureDir)}/call-"$COUNT".kh
if [ -n "$KH_PATH" ] && [ -f "$KH_PATH" ]; then
  cp "$KH_PATH" "$CAPTURE_FILE"
fi
printf 'KH=%s|ENV=%s:%s:%s:%s|ARGS=%s\\n' "$KH_PATH" "$SSH_ASKPASS_REQUIRE" "\${SSH_ASKPASS:-NONE}" "$DISPLAY" "$GIT_TERMINAL_PROMPT" "$*" >> ${JSON.stringify(sshLogFile)}
MODE=$(cat ${JSON.stringify(sshModeFile)})
if [ "$MODE" = "herdr_down" ]; then
  echo "herdr: server not running" >&2
  exit 1
fi
if [ "$MODE" = "host_key_changed" ]; then
  echo "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!" >&2
  exit 255
fi
printf '%s' '{"result":{"agents":[{"pane_id":"w1:p1","workspace_id":"w1","tab_id":"t1","terminal_id":"term-1","agent":"codex","agent_status":"working","cwd":"/srv/gpu/job","focused":false,"name":"gpu-worker","agent_session":{"value":"sess-gpu-1"}}]}}'
`,
      { mode: 0o755 },
    );

    const runner = createHerdrRemoteRunner({
      herdrBin: fakeHerdr,
      sshBin: fakeSsh,
      sshKeygenBin: "ssh-keygen",
      sshControlDir,
    });
    const monitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-fixture",
        config: makeConfig({
          hosts: [
            {
              machineId: "m-local-fixture",
              workstreamIds: ["ws-gpu"],
              expectedHostKeyFingerprint: fpA,
              knownHostsFile: fixtureKnownHosts,
            },
          ],
        }),
        runner,
      }),
    );

    // 1. Pinned enumeration succeeds, creates private 0700 ControlPath dir, and passes ONLY keyA!
    const snap = await monitor.probeNow();
    expect(snap.machines[0]).toMatchObject({
      machineId: "m-local-fixture",
      reachability: "online",
      hostKeyStatus: "verified",
      trustedHostKeyFingerprint: fpA,
      observedHostKeyFingerprint: fpA,
      agentCount: 1,
    });
    expect(snap.agents[0]!.title).toBe("gpu-worker");
    expect(fs.lstatSync(sshControlDir).mode & 0o777).toBe(0o700);

    const logLines = fs.readFileSync(sshLogFile, "utf8").trim().split("\n");
    expect(logLines).toHaveLength(1);
    const firstLog = logLines[0]!;
    const khPathMatch = /^KH=([^|]+)\|ENV=([^|]+)\|ARGS=(.*)$/.exec(firstLog);
    expect(khPathMatch).not.toBeNull();
    const khPath = khPathMatch![1]!;
    const envSummary = khPathMatch![2]!;
    const argsSummary = khPathMatch![3]!;
    expect(argsSummary).toContain("BatchMode=yes");
    expect(argsSummary).toContain("StrictHostKeyChecking=yes");
    expect(argsSummary).toContain("GlobalKnownHostsFile=none");
    expect(argsSummary).toContain("KnownHostsCommand=none");
    expect(argsSummary).toContain("VerifyHostKeyDNS=no");
    expect(argsSummary).toContain("UpdateHostKeys=no");
    expect(argsSummary).toContain("ClearAllForwardings=yes");
    expect(argsSummary).toContain("PermitLocalCommand=no");
    expect(argsSummary).toContain("ControlMaster=auto");
    expect(argsSummary).toContain(`ControlPersist=${SSH_CONTROL_PERSIST}`);
    expect(argsSummary).toContain(`ControlPath=${sshControlDir}/cm-`);
    expect(argsSummary).not.toContain("ControlMaster=no");
    expect(argsSummary).not.toContain("ControlPath=none");
    expect(argsSummary.endsWith("-- alice@100.64.0.44 herdr --session work agent list")).toBe(true);
    expect(envSummary).toBe("never:NONE::0");
    // Ephemeral pinned known_hosts passed to ssh contained ONLY keyA (NOT keyB!) and was cleaned up afterward.
    const capturedKh = fs.readFileSync(path.join(sshKhCaptureDir, "call-0.kh"), "utf8");
    expect(capturedKh).toContain(pubA);
    expect(capturedKh).not.toContain(pubB);
    expect(fs.existsSync(khPath)).toBe(false);

    // 2. Non-255 exit from ssh (exit 1) classifies honestly as ssh_reachable_herdr_unavailable and retains stale rows.
    fs.writeFileSync(sshModeFile, "herdr_down", "utf8");
    const snapHerdrDown = await monitor.probeNow();
    expect(snapHerdrDown.machines[0]).toMatchObject({
      reachability: "ssh_reachable_herdr_unavailable",
      failureCategory: "ssh_reachable_herdr_unavailable",
      historyState: "previously_online",
      trustedHostKeyFingerprint: fpA,
      stale: true,
      agentCount: 1,
    });

    // 3. Mismatched pin fails closed BEFORE invoking ssh!
    const mismatchMonitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-fixture",
        config: makeConfig({
          hosts: [
            {
              machineId: "m-local-fixture",
              workstreamIds: ["ws-gpu"],
              expectedHostKeyFingerprint: "SHA256:does-not-match-anything",
              knownHostsFile: fixtureKnownHosts,
            },
          ],
        }),
        runner,
      }),
    );
    const beforeCount = fs.readFileSync(sshLogFile, "utf8").trim().split("\n").length;
    const snapMismatch = await mismatchMonitor.probeNow();
    const afterCount = fs.readFileSync(sshLogFile, "utf8").trim().split("\n").length;
    expect(afterCount).toBe(beforeCount); // ssh was NEVER invoked!
    expect(snapMismatch.machines[0]).toMatchObject({
      reachability: "host_key_error",
      failureCategory: "host_key_changed",
      hostKeyStatus: "mismatch",
      trustedHostKeyFingerprint: null,
      observedHostKeyFingerprint: fpA,
    });

    // 4. Unreadable/missing knownHostsFile fails closed explicitly without invoking ssh!
    const missingKhMonitor = trackMonitor(
      new RemoteHostMonitor({
        configured: true,
        observer: "hub-fixture",
        config: makeConfig({
          hosts: [
            {
              machineId: "m-local-fixture",
              workstreamIds: ["ws-gpu"],
              knownHostsFile: path.join(dir, "missing_known_hosts"),
            },
          ],
        }),
        runner,
      }),
    );
    const snapMissingKh = await missingKhMonitor.probeNow();
    expect(fs.readFileSync(sshLogFile, "utf8").trim().split("\n").length).toBe(afterCount);
    expect(snapMissingKh.machines[0]).toMatchObject({
      reachability: "host_key_error",
      failureCategory: "host_key_unverified",
      hostKeyStatus: "unverified",
    });

    // Session validator blocks injection.
    expect(validateHerdrSession("default").ok).toBe(true);
    expect(validateHerdrSession("gpu_exp-1").ok).toBe(true);
    expect(validateHerdrSession("--evil").ok).toBe(false);
    expect(validateHerdrSession("work; rm -rf /").ok).toBe(false);
  }, 15_000);

  it("enforces private 0700 ControlPath dir, stable per-host/trust-scoped socket reuse, pin/destination isolation, and macOS socket length limits", async () => {
    const dir = makeTempDir();
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(dir, "key_wright_a")]);
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(dir, "key_wright_b")]);
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(dir, "key_babel")]);
    const pubWrightA = fs.readFileSync(path.join(dir, "key_wright_a.pub"), "utf8").trim();
    const pubWrightB = fs.readFileSync(path.join(dir, "key_wright_b.pub"), "utf8").trim();
    const pubBabel = fs.readFileSync(path.join(dir, "key_babel.pub"), "utf8").trim();
    const fpWrightA = computeSshKeySha256Fingerprint(pubWrightA.split(/\s+/)[1]!)!;
    const fpWrightB = computeSshKeySha256Fingerprint(pubWrightB.split(/\s+/)[1]!)!;
    const fpBabel = computeSshKeySha256Fingerprint(pubBabel.split(/\s+/)[1]!)!;

    const knownHosts = path.join(dir, "known_hosts");
    fs.writeFileSync(
      knownHosts,
      [
        `192.0.2.10 ${pubWrightA}`,
        `192.0.2.10 ${pubWrightB}`,
        `192.0.2.11 ${pubWrightA}`,
        `192.0.2.20 ${pubBabel}`,
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    // 1. macOS Unix socket path length safety under ~/.config/agent-manager/ssh/
    const defaultSock = buildControlSocketPath({
      controlDir: DEFAULT_SSH_CONTROL_DIR,
      destination: {
        target: "wright",
        hostname: "192.0.2.10",
        port: 22,
        user: "soheun",
        proxyJump: "bastion.example.invalid",
        proxyCommand: null,
        identityFiles: ["~/.ssh/id_ed25519"],
      },
      pinnedFingerprint: fpWrightA,
      matchedKeyMaterial: [pubWrightA],
    });
    expect(defaultSock.startsWith(`${DEFAULT_SSH_CONTROL_DIR}${path.sep}cm-`)).toBe(true);
    expect(Buffer.byteLength(defaultSock, "utf8") + OPENSSH_CONTROL_TMP_RESERVE_BYTES).toBeLessThanOrEqual(
      MAX_UNIX_SOCKET_PATH_BYTES,
    );
    expect(validateSshControlPath(`${dir}/${"x".repeat(110)}`).ok).toBe(false);

    // 2. Private directory permissions: pre-existing 0755 dir is tightened to 0700; symlink dir fails closed.
    const looseDir = path.join(dir, "ssh");
    fs.mkdirSync(looseDir, { mode: 0o755 });
    fs.chmodSync(looseDir, 0o755);
    expect(fs.lstatSync(looseDir).mode & 0o777).toBe(0o755);

    const wrightIpFile = path.join(dir, "wright-ip.txt");
    fs.writeFileSync(wrightIpFile, "192.0.2.10", "utf8");
    const sshControlLog = path.join(dir, "control-paths.log");
    const fakeHerdr = path.join(dir, "fake-herdr.sh");
    const fakeSsh = path.join(dir, "fake-ssh.sh");

    fs.writeFileSync(
      fakeHerdr,
      `#!/bin/sh
if [ "$1" = "machine" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  printf '%s' '[{"id":"m-wright","label":"wright","target":"wright","session":"default","enabled":true},{"id":"m-babel","label":"babel","target":"babel","session":"default","enabled":true}]'
  exit 0
fi
exit 2
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      fakeSsh,
      `#!/bin/sh
if [ "$1" = "-G" ]; then
  TARGET=""
  for a in "$@"; do
    TARGET="$a"
  done
  if [ "$TARGET" = "wright" ]; then
    HOST_IP=$(cat ${JSON.stringify(wrightIpFile)})
    printf 'hostname %s\\nport 22\\nuser alice\\n' "$HOST_IP"
  else
    printf 'hostname 192.0.2.20\\nport 22\\nuser alice\\n'
  fi
  exit 0
fi
CM="" CP="" PERSIST="" TARGET=""
PREV=""
for a in "$@"; do
  case "$a" in
    ControlMaster=*) CM="\${a#ControlMaster=}" ;;
    ControlPersist=*) PERSIST="\${a#ControlPersist=}" ;;
    ControlPath=*) CP="\${a#ControlPath=}" ;;
  esac
  if [ "$PREV" = "--" ]; then
    TARGET="$a"
  fi
  PREV="$a"
done
printf '%s|%s|%s|%s\\n' "$TARGET" "$CM" "$PERSIST" "$CP" >> ${JSON.stringify(sshControlLog)}
printf '%s' '{"result":{"agents":[{"pane_id":"w1:p1","workspace_id":"w1","tab_id":"t1","terminal_id":"term-1","agent":"codex","agent_status":"idle","focused":false,"name":"cluster-agent"}]}}'
`,
      { mode: 0o755 },
    );

    const runner = createHerdrRemoteRunner({
      herdrBin: fakeHerdr,
      sshBin: fakeSsh,
      sshKeygenBin: "ssh-keygen",
      sshControlDir: looseDir,
    });
    const wrightMachine: SavedHerdrMachine = { id: "m-wright", label: "wright", target: "wright", session: "default", enabled: true };
    const babelMachine: SavedHerdrMachine = { id: "m-babel", label: "babel", target: "babel", session: "default", enabled: true };

    // Probe 1 & 2 for wright (same pin, same destination) + Probe 3 for babel:
    const wrightProbe1 = await runner.listRemoteAgents(wrightMachine, {
      knownHostsFile: knownHosts,
      pinnedFingerprint: fpWrightA,
      timeoutMs: 4_000,
    });
    const wrightProbe2 = await runner.listRemoteAgents(wrightMachine, {
      knownHostsFile: knownHosts,
      pinnedFingerprint: fpWrightA,
      timeoutMs: 4_000,
    });
    const babelProbe = await runner.listRemoteAgents(babelMachine, {
      knownHostsFile: knownHosts,
      pinnedFingerprint: fpBabel,
      timeoutMs: 4_000,
    });
    // Probe 4: changed pin on wright (fpWrightA -> fpWrightB) must NOT reuse fpWrightA's socket!
    const wrightRotatedPin = await runner.listRemoteAgents(wrightMachine, {
      knownHostsFile: knownHosts,
      pinnedFingerprint: fpWrightB,
      timeoutMs: 4_000,
    });
    // Probe 5: changed destination for alias wright (192.0.2.10 -> 192.0.2.11) with same pin fpWrightA must NOT reuse!
    fs.writeFileSync(wrightIpFile, "192.0.2.11", "utf8");
    const wrightChangedDest = await runner.listRemoteAgents(wrightMachine, {
      knownHostsFile: knownHosts,
      pinnedFingerprint: fpWrightA,
      timeoutMs: 4_000,
    });

    expect(wrightProbe1.ok && wrightProbe2.ok && babelProbe.ok && wrightRotatedPin.ok && wrightChangedDest.ok).toBe(true);
    expect(fs.lstatSync(looseDir).mode & 0o777).toBe(0o700);

    const records = fs
      .readFileSync(sshControlLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const [target, cm, persist, cp] = line.split("|");
        return { target, cm, persist, cp: cp! };
      });
    expect(records).toHaveLength(5);
    for (const r of records) {
      expect(r.cm).toBe("auto");
      expect(r.persist).toBe("10m");
      expect(r.cp.startsWith(`${looseDir}${path.sep}cm-`)).toBe(true);
    }
    const [rWright1, rWright2, rBabel, rWrightPinB, rWrightNewIp] = records;
    // Stable socket reuse across ordinary probes for the same host & trust identity:
    expect(rWright1!.cp).toBe(rWright2!.cp);
    // Separate host gets its own socket:
    expect(rBabel!.cp).not.toBe(rWright1!.cp);
    // Changed pin gets a new pin-scoped socket (same dest suffix, different pin prefix):
    expect(rWrightPinB!.cp).not.toBe(rWright1!.cp);
    // Changed destination gets a new socket (same pin prefix, different dest suffix):
    expect(rWrightNewIp!.cp).not.toBe(rWright1!.cp);
    expect(path.basename(rWrightNewIp!.cp).split("-")[1]).toBe(path.basename(rWright1!.cp).split("-")[1]);
    expect(path.basename(rWrightPinB!.cp).split("-")[2]).toBe(path.basename(rWright1!.cp).split("-")[2]);

    // Symlink ControlPath directory fails closed without invoking ssh.
    const symlinkDir = path.join(dir, "am-ssh-symlink");
    fs.symlinkSync(looseDir, symlinkDir);
    expect(() => ensurePrivateSshControlDir(symlinkDir)).toThrow(/symlink/i);
    const symlinkRunner = createHerdrRemoteRunner({
      herdrBin: fakeHerdr,
      sshBin: fakeSsh,
      sshKeygenBin: "ssh-keygen",
      sshControlDir: symlinkDir,
    });
    const beforeSymlinkCount = fs.readFileSync(sshControlLog, "utf8").trim().split("\n").length;
    const symlinkRes = await symlinkRunner.listRemoteAgents(wrightMachine, {
      knownHostsFile: knownHosts,
      pinnedFingerprint: fpWrightA,
      timeoutMs: 4_000,
    });
    expect(symlinkRes.ok).toBe(false);
    expect(fs.readFileSync(sshControlLog, "utf8").trim().split("\n")).toHaveLength(beforeSymlinkCount);
  }, 15_000);
});
