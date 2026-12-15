import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";

function fixture(rows = "") {
  const dir = mkdtempSync(join(tmpdir(), "private-worker-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "private #1.db");
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE workstreams(id, name, main_agent_id, coordinator_id);
      CREATE TABLE agents(id, product, source, kind);
      CREATE TABLE dispatch_workers(agent_id, workstream_id, last_task_at, closed_at);
      CREATE TABLE status_events(agent_id, at, status);
      INSERT INTO workstreams VALUES ('ws','Agent Manager','main','coord');
      INSERT INTO agents(id, product, source) VALUES ('secret-worker','codex','herdr'),('b','claude','herdr'),
        ('c','agy-cli','herdr'),('d','/private/provider','herdr'),('e',NULL,'herdr'),
        ('main','codex','herdr'),('coord','codex','herdr'),('chat','codex','desktop');
      ${rows}
    `);
  } finally {
    db.close();
  }
  return { path, dir };
}

function run(path: string, until = "1000") {
  return spawnSync("python3", ["-I", "-B", "scripts/worker_usage.py", path, "--since-ms", "100", "--until-ms", until],
    { encoding: "utf8" });
}

it("reports only first working intervals in scope and leaves the snapshot unchanged", () => {
  const { path, dir } = fixture(`
    INSERT INTO dispatch_workers VALUES ('secret-worker','ws',100,NULL),('b','ws',140,400),
      ('c','ws',1000,NULL),('d','ws',99,NULL),('e','other',200,NULL),
      ('main','ws',100,NULL),('coord','ws',100,NULL),('chat','ws',100,NULL);
    INSERT INTO status_events VALUES
      ('secret-worker',10,'working'),('secret-worker',90,'done'),
      ('secret-worker',110,'working'),('secret-worker',130,'done'),
      ('secret-worker',160,'working'),('secret-worker',560,'idle'),
      ('b',200,'working'),('b',300,'working'),('b',321,'idle');
  `);
  const before = readFileSync(path);
  const result = run(path);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain("secret-worker");
  expect(JSON.parse(result.stdout)).toMatchObject({
    retainedAssignments: 2, assignmentsByProvider: { codex: 1, claude: 1 },
    coverage: { observed: 2 }, observedWorkingMs: { n: 2, total: 141, median: 70.5, p90: 121 },
    tokenUsage: null,
  });
  expect(readFileSync(path)).toEqual(before);
  expect(readdirSync(dir)).toEqual(["private #1.db"]);
});

it("counts uncertain, interrupted and missing intervals without inventing durations", () => {
  const { path } = fixture(`
    INSERT INTO dispatch_workers VALUES ('secret-worker','ws',100,NULL),('b','ws',110,NULL),
      ('c','ws',120,NULL),('d','ws',100,190),('e','ws',130,NULL);
    INSERT INTO status_events VALUES ('secret-worker',110,'blocked'),('b',120,'working'),
      ('b',300,'stopped'),('c',130,'working'),('c',150,'unknown'),('c',155,'done'),
      ('d',180,'working'),('d',200,'done'),('e',1000,'working');
  `);
  const result = run(path);
  expect(result.status).toBe(0);
  expect(result.stdout).not.toContain("/private");
  expect(JSON.parse(result.stdout)).toMatchObject({
    retainedAssignments: 5, assignmentsByProvider: { unavailable: 2, "agy-cli": 1 },
    coverage: { observed: 0, blocked: 1, stopped: 1, ambiguous: 1, unfinished: 1, unobserved: 1 },
    observedWorkingMs: { n: 0, total: null, median: null, p90: null },
  });
});

it("rejects ambiguous starts and reversed clocks", () => {
  const { path } = fixture(`
    INSERT INTO dispatch_workers VALUES ('b','ws',100,NULL),('c','ws',100,NULL);
    INSERT INTO status_events VALUES ('b',110,'idle'),('b',130,'working'),('b',160,'done'),
      ('c',110,'working'),('c',200,'working'),('c',150,'done');
  `);
  expect(JSON.parse(run(path).stdout).coverage.ambiguous).toBe(2);
});

it("distinguishes an empty sample from an unavailable snapshot without exposing its path", () => {
  const { path, dir } = fixture();
  expect(JSON.parse(run(path).stdout).retainedAssignments).toBe(0);
  const duplicate = fixture("INSERT INTO workstreams VALUES ('ws2','Agent Manager',NULL,NULL);");
  writeFileSync(path + "-wal", "fixture");
  for (const result of [run(path), run(duplicate.path), run(join(dir, "missing")), run(path, "100"), run(path, path)]) {
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private");
  }
  expect(readdirSync(dir).sort()).toEqual(["private #1.db", "private #1.db-wal"]);
});

it.each([
  ["below assignment", "110", "90", "NULL"],
  ["at exclusive cutoff", "110", "1000", "NULL"],
  ["past cutoff", "110", "1200", "NULL"],
  ["after closure", "110", "250", "200"],
  ["missing timestamp", "110", "NULL", "NULL"],
  ["text timestamp", "110", "'bad'", "NULL"],
  ["fractional timestamp", "110", "120.5", "NULL"],
  ["invalid preceding evidence", "NULL", "110", "NULL"],
  ["reversal before working", "1200", "110", "NULL"],
  ["reversal before assignment", "95", "90", "NULL"],
])("does not bridge %s in insertion order", (_, first, middle, closed) => {
  const { path } = fixture(`
    INSERT INTO dispatch_workers VALUES ('b','ws',100,${closed});
    INSERT INTO status_events VALUES ('b',${first},'working'),('b',${middle},'working'),
      ('b',140,'working'),('b',150,'done');
  `);
  expect(JSON.parse(run(path).stdout)).toMatchObject({
    coverage: { observed: 0, ambiguous: 1 }, observedWorkingMs: { n: 0, total: null },
  });
});

it("keeps the closing instant inclusive and censors a monotone exit at the window end", () => {
  const { path } = fixture(`
    INSERT INTO dispatch_workers VALUES ('b','ws',100,200),('c','ws',100,NULL);
    INSERT INTO status_events VALUES ('b',100,'working'),('b',200,'done'),
      ('c',120,'working'),('c',1000,'idle'),('c',1200,'done');
  `);
  expect(JSON.parse(run(path).stdout)).toMatchObject({
    coverage: { observed: 1, unfinished: 1 }, observedWorkingMs: { n: 1, total: 100 },
  });
});

it("uses known Herdr kinds only for null products and never echoes unknown values", () => {
  const { path } = fixture(`
    INSERT INTO agents(id,product,source,kind) VALUES
      ('f',NULL,'herdr','codex'),('g',NULL,'herdr','claude'),('h',NULL,'herdr','agy'),
      ('i',NULL,'herdr','agy-cli'),('j',NULL,'herdr','unknown'),('k',NULL,'herdr',NULL),
      ('l',NULL,'herdr','/private/kind'),('m','/private/product','herdr','codex'),
      ('n','claude','herdr','codex');
    INSERT INTO dispatch_workers SELECT id,'ws',100,NULL FROM agents WHERE length(id)=1 AND id >= 'f';
  `);
  const result = run(path);
  expect(result.status).toBe(0);
  expect(result.stdout).not.toContain("/private");
  expect(JSON.parse(result.stdout).assignmentsByProvider).toEqual({
    codex: 1, claude: 2, "agy-cli": 2, unavailable: 4,
  });
});

it.each(["150", "120", "NULL", "'bad'", "160.5"])(
  "rejects timestamp %s after an observed, blocked or stopped outcome",
  (at) => {
    const { path } = fixture(`
      INSERT INTO dispatch_workers VALUES ('b','ws',100,NULL),('c','ws',100,NULL),('d','ws',100,140);
      INSERT INTO status_events VALUES
        ('b',110,'working'),('b',140,'idle'),('b',150,'working'),('b',${at},'done'),
        ('c',110,'blocked'),('c',150,'working'),('c',${at},'done'),
        ('d',110,'stopped'),('d',150,'working'),('d',${at},'done');
    `);
    expect(JSON.parse(run(path).stdout)).toMatchObject({
      coverage: { ambiguous: 3, observed: 0, blocked: 0, stopped: 0 },
      observedWorkingMs: { n: 0, total: null },
    });
  },
);

it("preserves the first outcome when later spells are ordered, even beyond the cutoff", () => {
  const { path } = fixture(`
    INSERT INTO dispatch_workers VALUES ('b','ws',100,NULL),('c','ws',100,NULL),('d','ws',100,NULL);
    INSERT INTO status_events VALUES
      ('b',110,'working'),('b',140,'done'),('b',150,'working'),('b',800,'idle'),
      ('c',110,'blocked'),('c',150,'working'),('c',700,'done'),
      ('d',110,'stopped'),('d',150,'working'),('d',1000,'idle');
  `);
  expect(JSON.parse(run(path).stdout)).toMatchObject({
    coverage: { ambiguous: 0, observed: 1, blocked: 1, stopped: 1 },
    observedWorkingMs: { n: 1, total: 30 },
  });
});

it("detects a reversal back into a completed interval after the window ends", () => {
  const { path } = fixture(`
    INSERT INTO dispatch_workers VALUES ('b','ws',100,NULL);
    INSERT INTO status_events VALUES ('b',110,'working'),('b',150,'done'),('b',1100,'working'),('b',130,'idle');
  `);
  expect(JSON.parse(run(path).stdout).coverage.ambiguous).toBe(1);
});
