// The private page to read research from a phone, at /phone/research/ on the listener of the Hub control page.
//
// Off unless the code that starts the Hub passes it to startHubControl(). Nothing does yet.
// - It needs a research grant (server/researchAccess.ts) and no machine grant. A machine grant alone opens nothing here.
// - It only reads. It starts no assistant and no job, and it accepts GET alone.
// - Content comes from a trusted source of texts that are ready to leave the laptop. It never opens a research file.

import { createHash } from "node:crypto";
import type http from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { uniqueId } from "../shared/hubProtocol.ts";
import { extractPhoneTokenFromHeaders, formatPhoneAuthCookie, type PhoneProjectionConfig } from "./phoneServer.ts";
import { phoneSignInPage } from "./phoneSignIn.ts";
import { researchGate, type ResearchCall, type ResearchGrants, type ResearchRefusal, type ResearchResult } from "./researchAccess.ts";

export const RESEARCH_ROOT = "/phone/research/";
/**
 * On each answer about a project that the phone may read, also on a 404, 412 and 428. It stays the same as long as the
 * grant does, and a grant that was given again has another one. So a page that missed the end of its access can see
 * that what it shows is from before, and drop it. It is no credential, and a request with it gets nothing.
 */
export const RESEARCH_ACCESS_HEADER = "x-atlas-research-access";

/** One stored text and the epoch of the project that it belongs to. */
export interface ResearchText {
  epoch: string;
  /**
   * Which complete copy it belongs to. One project has many of them in one epoch. Letters, digits, ".", "_" and "-", at
   * most 128, and never the same for two different copies. A digest of the whole copy fits.
   */
  version: string;
  /** JSON for the page, sent as it is. This route does not know its fields, and it does not look for private paths. */
  json: string;
}
/**
 * The copies on the Hub. Every text was prepared for export before it was stored. There is no raw form to fall back to.
 * The methods only read what is stored here, and end before they return. They throw if they do not know the answer.
 */
export interface ResearchReadSource {
  /** As in ResearchSources: null if the project is not on the Hub now, and a new ID each time that it is added. */
  projectEpoch(project: string): string | null;
  /** What the page needs first, with the title and the list of items. Null if no complete copy arrived yet. */
  overview(project: string): ResearchText | null;
  /**
   * One item of exactly this version. "changed" if this is not the version that overview() gives now, whether or not the
   * newer one has the item. Null if this version has no such item.
   */
  item(project: string, version: string, id: string): ResearchText | "changed" | null;
}
/** The built page, held in memory. `files` has the names after RESEARCH_ROOT, such as "assets/index-1a2b.js". */
export interface ResearchPage {
  html: string;
  files: ReadonlyMap<string, { type: string; body: Uint8Array }>;
}

export interface ResearchEntryOptions {
  config: PhoneProjectionConfig;
  /** The open registry with the phone credentials. */
  registry: DatabaseSync;
  grants: ResearchGrants;
  source: ResearchReadSource;
  page: ResearchPage;
}

/** Answers a request for a path under RESEARCH_ROOT. The listener has already checked the host, the login and the address. */
export type ResearchEntry = (req: http.IncomingMessage, res: http.ServerResponse) => void;

// The page brings its scripts as files. A formula has its sizes in style attributes.
const PAGE_POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; " +
  "connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
const ITEM = /^[a-z0-9][a-z0-9-]{0,99}$/;
const VERSION = /^[\w.-]{1,128}$/;
/** A random grant ID cannot be found from its hash. The page must not get the ID itself. */
const accessOf = (grant: string): string => createHash("sha256").update(`project-atlas/research-access/v1\0${grant}`).digest("hex");

export function researchEntry({ config, registry, grants, source, page }: ResearchEntryOptions): ResearchEntry {
  const gate = researchGate(config, `https://${config.allowedHosts[0]}:8443`, {
    grants, registry, projectEpoch: (project) => source.projectEpoch(project),
  });

  function answer(req: http.IncomingMessage, res: http.ServerResponse): void {
    const json = (status: number, body: string) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-security-policy": "default-src 'none'" });
      res.end(body);
    };
    const refuse = (status: number, error: string) => json(status, JSON.stringify({ error }));
    const path = req.url!.slice(RESEARCH_ROOT.length);
    if (req.method !== "GET") return refuse(405, "Only reading is possible here.");

    const signIn = req.headers["x-am-phone-sign-in"] === "1";
    const site = req.headers["sec-fetch-site"];
    // Another port of this host shares the cookie. A link from there may open the page, and nothing else.
    if ((signIn || path !== "") && site !== undefined && site !== "same-origin") return refuse(403, "Open this from the research page.");
    if (signIn && path !== "") return refuse(403, "Sign in on the research page.");

    // A cookie opens the page but cannot renew itself, so a sign-in counts only with the credential in its own header.
    const { cookie: _, ...withoutCookie } = req.headers;
    const call: ResearchCall = { headers: signIn ? withoutCookie : req.headers, remoteAddress: req.socket.remoteAddress };
    const denied = (reason: ResearchRefusal) => reason === "credential" ? refuse(401, "Sign in on the research page.") : refuse(403, "No access.");

    if (path.startsWith("api/projects/")) {
      const [project, items, id, ...more] = path.slice("api/projects/".length).split("/");
      const wanted = items === undefined ? "overview" : items === "items" && id !== undefined && ITEM.test(id) && !more.length ? "item" : null;
      if (!project || !uniqueId.test(project) || !wanted) return refuse(404, "Not found.");
      // One version and no list, weak tag or "*", because each of those could match another copy.
      const pinned = /^"([\w.-]{1,128})"$/.exec(req.headers["if-match"] ?? "")?.[1];
      let access = "";
      const read: ResearchResult<ResearchText | "unpinned" | "changed" | null> = gate.enter(call, { project, scope: "read" }, (permit) => {
        // From the grant that this check found, so that it always belongs to the text of the same answer.
        access = accessOf(permit.grant);
        if (wanted === "item" && pinned === undefined) return "unpinned";
        const text = wanted === "overview" ? source.overview(project) : source.item(project, pinned!, id!);
        if (!text || text === "changed") return text;
        // A text of an earlier time of this project is not part of this grant.
        if (text.epoch !== source.projectEpoch(project) || !VERSION.test(text.version)) throw new Error("The stored copy does not fit the project");
        return wanted === "item" && text.version !== pinned ? "changed" : text;
      });
      if (!read.ok) return denied(read.reason);
      res.setHeader(RESEARCH_ACCESS_HEADER, access);
      if (read.value === "unpinned") return refuse(428, "Say which version of the overview this item belongs to.");
      if (read.value === "changed") return refuse(412, "This project has a newer copy. Load the overview again.");
      if (read.value === null) return refuse(404, wanted === "overview" ? "No complete copy yet." : "Not in this copy.");
      res.setHeader("etag", `"${read.value.version}"`);
      return json(200, read.value.json);
    }

    const mine = gate.projects(call);
    if (path === "api/projects") return mine.ok ? json(200, JSON.stringify({ projects: mine.value })) : denied(mine.reason);

    // The page itself, its files and a sign-in need at least one project to read.
    const allowed = mine.ok && mine.value.length > 0;
    if (signIn) {
      const token = extractPhoneTokenFromHeaders(call.headers);
      if (!mine.ok) return denied(mine.reason);
      if (!allowed || !token) return denied("grant");
      res.writeHead(204, { "set-cookie": formatPhoneAuthCookie(token) });
      res.end();
      return;
    }
    if (path === "") {
      if (!allowed && req.headers.accept?.includes("text/html") && (mine.ok || mine.reason === "credential")) {
        const form = phoneSignInPage(mine.ok ? "research-needed" : "research");
        res.writeHead(mine.ok ? 403 : 401, { "content-type": "text/html; charset=utf-8", "content-security-policy": form.policy });
        res.end(form.html);
        return;
      }
      if (!allowed) return denied(mine.ok ? "grant" : mine.reason);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": PAGE_POLICY });
      res.end(page.html);
      return;
    }
    if (!allowed) return denied(mine.ok ? "grant" : mine.reason);
    const file = page.files.get(path);
    if (!file) return refuse(404, "Not found.");
    res.writeHead(200, { "content-type": file.type });
    res.end(file.body);
  }

  return (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("cross-origin-resource-policy", "same-origin");
    try {
      answer(req, res);
    } catch {
      // A busy database, an unknown project state or a source that failed. The cause can name private things.
      console.error("Hub research: a request could not be checked or read");
      if (res.headersSent) return void res.destroy();
      res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not available now. Try again." }));
    }
  };
}
