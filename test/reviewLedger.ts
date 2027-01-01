// The review ledger that the retired PR automation left behind, with the tables that code of this release still reads.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const ledgerPath = (home: string): string => join(home, ".config/agent-manager/reviews/pr-review.db");

/** Creates an empty ledger in a temporary home. `seed` is SQL to run after that. */
export function createReviewLedger(home: string, seed = ""): void {
  const file = ledgerPath(home);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE heads(pr integer, sha text, base text not null, author text not null, idea text,
        state text not null default 'pending', ticket text unique, body text, primary key(pr, sha));
      CREATE TABLE reviews(pr integer, sha text, url text not null, report text not null,
        result text, routed integer default 0, primary key(pr, sha));
      CREATE TABLE deliveries(key text primary key, recipient text not null, state text not null);
      CREATE TABLE round_holds(pr integer, sha text, reason text, decision text, primary key(pr, sha));
      CREATE TABLE reviewers(pr integer, agent text, primary key(pr, agent));
      ${seed}`);
  } finally { db.close(); }
}

/** The rows with which the earlier release recorded that its server wrote this ledger. */
export const serverWriter = (mode: { instance: string; workstream: string; generation: number }): string => `
  CREATE TABLE review_writer(repo text primary key, mode text not null, instance text not null, workstream text not null, generation integer not null);
  CREATE TABLE review_trial(repo text primary key, instance text not null, epoch integer not null, mode text not null, generation integer not null) strict;
  INSERT INTO review_writer VALUES('soheunyi/agent-manager','server','${mode.instance}','${mode.workstream}',1);
  INSERT INTO review_trial VALUES('soheunyi/agent-manager','${mode.instance}',${mode.generation},'server',1);`;
