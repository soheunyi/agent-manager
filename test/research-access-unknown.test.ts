import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import { ResearchGrants, researchGate, researchOwner, type ResearchCall, type ResearchSources } from "../server/researchAccess.ts";

// Everything here is invented.
const host = "hub.example.ts.net";
const user = "owner@example.org";

it("stops every project while one of them has no answer, except for taking access away", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "atlas-access-unknown-"));
  const registry = new Registry(path.join(dir, "registry.db"), { cacheFile: ":memory:" });
  const grants = new ResearchGrants(path.join(dir, "research-grants.db"));
  try {
    const config = loadPhoneProjectionConfig(hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: host } }, user));
    const [tides, birds] = [randomUUID(), randomUUID()];
    const phone = registry.phoneCredentials.issue({ label: "phone" });
    const call: ResearchCall = { headers: { host: `${host}:8443`, "tailscale-user-login": user, authorization: `Bearer ${phone.token}` }, remoteAddress: "127.0.0.1" };
    let known = true;
    const sources: ResearchSources = { grants, registry: registry.getDatabase(), projectEpoch: (id) => {
      if (id === birds && !known) throw new Error("not loaded");
      return "first";
    } };
    const gate = researchGate(config, `https://${host}:8443`, sources);
    const owner = researchOwner(sources);
    owner.grant(phone.credential.id, tides, "read");
    owner.grant(phone.credential.id, birds, "read");

    known = false;
    let ran = false;
    const act = () => { ran = true; };
    // Each check looks at every grant.
    expect(() => gate.enter(call, { project: tides, scope: "read" }, act)).toThrow("not loaded");
    expect(() => gate.projects(call)).toThrow("not loaded");
    expect(() => owner.change(act)).toThrow("not loaded");
    expect(ran).toBe(false);
    known = true;
    expect(gate.projects(call)).toEqual({ ok: true, value: [tides, birds].sort() });
    known = false;
    expect(owner.revoke(phone.credential.id, birds)).toBe(1);
    expect(gate.enter(call, { project: tides, scope: "read" }, act).ok).toBe(true);
    expect(ran).toBe(true);
  } finally {
    grants.close();
    registry.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
