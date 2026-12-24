import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agyWakeDir,
  installAgyWakeSidecar,
  REPO,
  statusAgyWakeSidecar,
  uninstallAgyWakeSidecar,
} from "../scripts/skill.ts";

describe("agy wake sidecar installer", () => {
  let home = "";

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-wake-home-")));
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("installs only the sidecar folder without enabling it, reports unchanged, and removes cleanly", () => {
    const dir = agyWakeDir(home);
    expect(statusAgyWakeSidecar(home)).toBe("not installed");

    expect(installAgyWakeSidecar(home, REPO, "/opt/homebrew/bin/node")).toBe("installed");
    expect(statusAgyWakeSidecar(home)).toBe("installed");

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "sidecar.json"), "utf8")) as Record<string, unknown>;
    expect(manifest.display_name).toBe("Agent Manager Wake");
    expect(manifest.command).toBe("/opt/homebrew/bin/node");
    expect(manifest.args).toEqual(["sidecar.mjs"]);
    expect(manifest.enabled).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "sidecar.mjs"))).toBe(true);
    // Must not create or modify config.json.
    expect(fs.existsSync(path.join(home, ".gemini", "config", "config.json"))).toBe(false);

    expect(installAgyWakeSidecar(home, REPO, "/opt/homebrew/bin/node")).toBe("unchanged");
    expect(installAgyWakeSidecar(home, REPO, "/usr/local/bin/node")).toBe("updated");

    expect(uninstallAgyWakeSidecar(home)).toBe("removed");
    expect(fs.existsSync(dir)).toBe(false);
    expect(uninstallAgyWakeSidecar(home)).toBe("absent");
  });

  it("leaves a foreign sidecar folder alone", () => {
    const dir = agyWakeDir(home);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "sidecar.json"), JSON.stringify({ display_name: "Other Sidecar", args: ["other.mjs"] }));
    expect(statusAgyWakeSidecar(home)).toBe("not ours");
    expect(installAgyWakeSidecar(home, REPO, "/opt/homebrew/bin/node")).toBe("skipped: not our sidecar");
    expect(uninstallAgyWakeSidecar(home)).toBe("skipped: not our sidecar");
    expect(fs.existsSync(path.join(dir, "sidecar.json"))).toBe(true);
  });

  it("reports and repairs a missing script, and never writes through a link", () => {
    const script = path.join(agyWakeDir(home), "sidecar.mjs");
    installAgyWakeSidecar(home, REPO, "/opt/homebrew/bin/node");
    fs.rmSync(script);
    expect(statusAgyWakeSidecar(home)).toBe("incomplete");
    expect(installAgyWakeSidecar(home, REPO, "/opt/homebrew/bin/node")).toBe("updated");
    expect(statusAgyWakeSidecar(home)).toBe("installed");

    const outside = path.join(home, "outside.mjs");
    fs.writeFileSync(outside, "keep");
    fs.rmSync(script);
    fs.symlinkSync(outside, script);
    expect(installAgyWakeSidecar(home, REPO, "/usr/local/bin/node")).toBe("skipped: not our sidecar");
    expect(statusAgyWakeSidecar(home)).toBe("not ours");
    expect(uninstallAgyWakeSidecar(home)).toBe("skipped: not our sidecar");
    expect(fs.readFileSync(outside, "utf8")).toBe("keep");

    // The same holds for a linked manifest, even one with our content.
    fs.rmSync(script);
    const manifest = path.join(agyWakeDir(home), "sidecar.json");
    fs.renameSync(manifest, path.join(home, "manifest.json"));
    fs.symlinkSync(path.join(home, "manifest.json"), manifest);
    expect(statusAgyWakeSidecar(home)).toBe("not ours");
    expect(uninstallAgyWakeSidecar(home)).toBe("skipped: not our sidecar");
  });

  it("plain skill:install does not install the sidecar", () => {
    execFileSync(process.execPath, [path.join(REPO, "scripts", "skill.ts"), "install"], {
      env: { ...process.env, HOME: home, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    expect(fs.existsSync(agyWakeDir(home))).toBe(false);
  });
});
