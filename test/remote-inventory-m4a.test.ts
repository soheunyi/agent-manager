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
  validateKnownHostsFile,
  validateMachineId,
  validateSshTarget,
} from "../server/remoteHostsConfig.ts";
import {
  buildHostKeyLookupArgs,
  buildMachineListArgs,
  buildMachineStatusArgs,
  buildRemoteAgentListArgs,
  buildSshResolveArgs,
  classifyRemoteError,
  noninteractiveSshEnv,
  parseKnownHostsFingerprints,
  parseMachineStatusJson,
  parseRemoteAgentListPayload,
  parseSavedMachinesJson,
  parseSshTarget,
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

  it("loads remote-hosts.json from disposable temp path and stays unconfigured when missing", () => {
    const dir = makeTempDir();
    const missing = loadRemoteHostsConfig(path.join(dir, "does-not-exist.json"));
    expect(missing.configured).toBe(false);
    expect(missing.error).toBeNull();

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

    // 6. Target destination changes for the same machineId: invalidates old host-key baseline until re-verified.
    clock += 10_000;
    saved = [{ id: "m-life", label: "lab-east", target: "user@100.64.0.99", session: "default", enabled: true }];
    await monitor.syncSavedMachines();
    expect(monitor.getSnapshot(clock).machines[0]).toMatchObject({
      target: "user@100.64.0.99",
      hostKeyFingerprint: null,
      hostKeyStatus: "unverified",
    });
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
