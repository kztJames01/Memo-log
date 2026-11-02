import fs from "node:fs/promises";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli/runCli.js";
import { reviewUrl, runReview, shouldAutoOpen, shouldLaunchReview } from "../src/cli/review.js";
import { startReviewServer, type ReviewServerHandle } from "../src/server/reviewServer.js";
import { REVIEW_CSS, REVIEW_JS } from "../src/server/reviewAssets.js";
import { loadTicket, loadTickets } from "../src/engine/tickets.js";

// Raw client so tests can set Host/Origin freely (fetch forbids it).
function http(
  handle: ReviewServerHandle,
  method: string,
  pathname: string,
  opts: { headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: handle.port,
        method,
        path: pathname,
        headers: { Host: `127.0.0.1:${handle.port}`, ...opts.headers },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

const handles: ReviewServerHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
});

async function fixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "memolog-review-"));
  await runCli(["init", root]);
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.writeFile(path.join(root, "src/a.ts"), "export function a(x: number) { return x; }\n");
  await runCli(["scan", root, "--quiet"]);
  await runCli(["session", "start", "review test", "-C", root]);
  await fs.writeFile(path.join(root, "src/a.ts"), "export function a(x: number, y: number) { return x + y; }\nexport const b = 1;\n");
  await runCli(["scan", root, "--quiet"]);
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    await runCli(["session", "end", "-C", root]);
  } finally {
    process.stdout.write = originalWrite;
  }
  return root;
}

async function start(root: string, writes = false): Promise<ReviewServerHandle> {
  const handle = await startReviewServer({ rootDir: root, allowWrites: writes, token: "a".repeat(32) });
  handles.push(handle);
  return handle;
}

describe("review server security", () => {
  it("binds loopback, requires the token, and guards Host/Origin", async () => {
    const root = await fixture();
    const h = await start(root, true);
    expect(h.host).toBe("127.0.0.1");
    expect(h.url).toContain(`http://127.0.0.1:${h.port}/?token=`);

    const unauthRoot = await http(h, "GET", "/");
    expect(unauthRoot.status).toBe(401);
    expect(String(unauthRoot.headers["content-type"])).toContain("text/html");
    expect(unauthRoot.text).toContain("Token required");
    expect(unauthRoot.text).not.toContain("review test");
    expect((await http(h, "GET", "/?token=wrong")).status).toBe(401);
    expect((await http(h, "GET", `/t/${"b".repeat(32)}/inbox`)).status).toBe(404);
    const entry = await http(h, "GET", `/?token=${h.token}`);
    expect(entry.status).toBe(303);
    expect(entry.headers["location"]).toBe(`/t/${h.token}/inbox`);

    const rebinding = await http(h, "GET", `/t/${h.token}/inbox`, { headers: { Host: "evil.example:80" } });
    expect(rebinding.status).toBe(403);

    const page = await http(h, "GET", `/t/${h.token}/inbox`);
    expect(page.status).toBe(200);
    expect(String(page.headers["content-security-policy"])).toContain("default-src 'none'");
    expect(String(page.headers["content-security-policy"])).not.toContain("unsafe-inline");
    expect(page.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("rejects cross-origin and token-less POSTs, and all writes when disabled", async () => {
    const root = await fixture();
    const id = loadTickets(root)[0]!.id;
    const ro = await start(root, false);
    const body = "reason=nope";
    const form = { "Content-Type": "application/x-www-form-urlencoded" };
    const sameOrigin = { ...form, Origin: `http://127.0.0.1:${ro.port}` };
    expect((await http(ro, "POST", `/t/${ro.token}/ticket/${id}/bounce`, { headers: sameOrigin, body })).status).toBe(403);
    expect(loadTicket(root, id)?.state).toBe("open");

    const rw = await startReviewServer({ rootDir: root, allowWrites: true, token: "c".repeat(32) });
    handles.push(rw);
    const evil = { ...form, Origin: "http://evil.example" };
    expect((await http(rw, "POST", `/t/${rw.token}/ticket/${id}/bounce`, { headers: evil, body })).status).toBe(403);
    expect((await http(rw, "POST", `/t/${rw.token}/ticket/${id}/bounce`, { headers: form, body })).status).toBe(403);
    expect(loadTicket(root, id)?.state).toBe("open");
  });

  it("serves no external URLs from any page or asset", async () => {
    const root = await fixture();
    const id = loadTickets(root)[0]!.id;
    const h = await start(root, true);
    const pages = ["inbox", "context", "board", "cards", `ticket/${id}`, "context?file=src/a.ts"];
    const bodies = [REVIEW_CSS, REVIEW_JS];
    for (const page of pages) {
      const res = await http(h, "GET", `/t/${h.token}/${page}`);
      expect(res.status).toBe(200);
      bodies.push(res.text);
    }
    const legacyList = await http(h, "GET", `/t/${h.token}/list`);
    expect(legacyList.status).toBe(302);
    expect(legacyList.headers["location"]).toBe(`/t/${h.token}/context`);

    const inboxHtml = (await http(h, "GET", `/t/${h.token}/inbox`)).text;
    expect(inboxHtml).toContain('class="inbox-layout"');
    expect(inboxHtml).toContain('class="ticket-queue rail"');
    expect(inboxHtml).toContain("GROUPS VERIFIED /");
    expect(inboxHtml).toContain("ATTACHED CONTEXT");
    expect(inboxHtml).toContain("RECENT ACTIVITY");
    expect(inboxHtml).toContain("FIELD MANUAL / LOCAL REVIEW");
    expect(inboxHtml).not.toContain("you@example.com");
    expect(REVIEW_CSS).toContain('--display:"Arial Narrow","Aptos Display","Helvetica Neue",sans-serif');
    expect(REVIEW_CSS).toContain('--body:"Helvetica Neue","Segoe UI",sans-serif');
    expect(REVIEW_JS).toContain("data-base");

    const contextHtml = (await http(h, "GET", `/t/${h.token}/context?file=src/a.ts`)).text;
    expect(contextHtml).toContain("TOKEN BUDGET");
    expect(contextHtml).toContain("[src/a.ts:");

    for (const body of bodies) {
      expect(body).not.toMatch(/(?:https?:)?\/\/(?!127\.0\.0\.1)[a-z0-9.-]+\.[a-z]{2,}/i);
      expect(body).not.toMatch(/<script[^>]*>[^<]/); // no inline scripts
      expect(body).not.toMatch(/\sstyle="/); // no inline styles (blocked by CSP)
    }
  });

  it("escapes ticket content", async () => {
    const root = await fixture();
    const [ticket] = loadTickets(root);
    const file = path.join(root, ".memo-log/tickets", `${ticket!.id}.json`);
    const raw = JSON.parse(await fs.readFile(file, "utf8"));
    raw.title = "<img src=x onerror=alert(1)>";
    await fs.writeFile(file, JSON.stringify(raw));
    const h = await start(root);
    const res = await http(h, "GET", `/t/${h.token}/ticket/${ticket!.id}`);
    expect(res.text).not.toContain("<img src=x");
    expect(res.text).toContain("&lt;img src=x");
  });
});

describe("review discovery and filtering", () => {
  it("searches tickets, filters board data, and escapes filter values", async () => {
    const root = await fixture();
    const h = await start(root, true);
    const get = (route: string) => http(h, "GET", `/t/${h.token}/${route}`);

    const titleMatch = await get("board?q=review+test");
    expect(titleMatch.text).toContain("1 / 1 TICKETS");
    expect(titleMatch.text).toContain('class="card board-card');

    const pathMatch = await get("board?q=src%2Fa.ts&priority=urgent&category=utils");
    expect(pathMatch.text).toContain("1 / 1 TICKETS");

    const noMatch = await get("board?q=no-such-ticket");
    expect(noMatch.text).toContain("0 / 1 TICKETS");
    expect(noMatch.text).toContain("No matching tickets");
    expect(noMatch.text).not.toContain('class="card board-card');

    const wrongPriority = await get("board?priority=low");
    expect(wrongPriority.text).toContain("0 / 1 TICKETS");

    const emptyInbox = await get("inbox?q=no-such-ticket");
    expect(emptyInbox.text).toContain("All clear");
    expect(emptyInbox.text).toContain("0 / 1 TICKETS");

    const malicious = await get(`board?q=${encodeURIComponent("<img src=x onerror=alert(1)>")}`);
    expect(malicious.text).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(malicious.text).not.toContain("<img src=x");
  });
});

describe("review server actions share the core gates", () => {
  it("approves, enforces evidence, bounces, and reopens via the same core", async () => {
    const root = await fixture();
    const id = loadTickets(root)[0]!.id;
    const h = await start(root, true);
    const post = (route: string, body: string) =>
      http(h, "POST", `/t/${h.token}/ticket/${id}/${route}`, {
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: `http://127.0.0.1:${h.port}` },
        body,
      });

    expect((await post("approve", "")).status).toBe(303);
    expect(loadTicket(root, id)?.state).toBe("needs_review");
    const reviewPage = await http(h, "GET", `/t/${h.token}/inbox`);
    expect(reviewPage.text).toContain("Needs review");
    expect(reviewPage.text).toContain("RECENT ACTIVITY");
    expect(reviewPage.text).toContain("accept");

    // F-12: done is refused while items lack evidence.
    const refused = await post("approve", "");
    expect(refused.headers["location"]).toContain("e=1");
    expect(loadTicket(root, id)?.state).toBe("needs_review");

    const items = loadTicket(root, id)!.checklist;
    const noEvidence = await post("check", `item=${items[0]!.id}`);
    expect(noEvidence.headers["location"]).toContain("e=1");
    for (const item of items) {
      await post("check", `item=${item.id}&evidence=${encodeURIComponent(item.ref)}`);
    }
    expect(loadTicket(root, id)?.checklist.every((i) => i.status === "done" && i.evidence)).toBe(true);
    await post("approve", "");
    expect(loadTicket(root, id)?.state).toBe("done");

    await post("reopen", "");
    expect(loadTicket(root, id)?.state).toBe("needs_review");
    await post("bounce", "reason=needs+tests");
    expect(loadTicket(root, id)?.state).toBe("blocked");
    expect(loadTicket(root, id)?.blockedReason).toBe("needs tests");
    expect(loadTicket(root, id)?.stateHistory.at(-1)?.actor).toBe("human");
    const blockedPage = await http(h, "GET", `/t/${h.token}/inbox`);
    expect(blockedPage.text).toContain("Blocked — needs you");
    expect(blockedPage.text).toContain("needs tests");
  });
});

describe("review launch behavior", () => {
  it("defaults to IDE integrated browser (no external OS browser unless --open)", () => {
    expect(shouldAutoOpen(undefined, true, {})).toBe(false);
    expect(shouldAutoOpen(undefined, true, { BROWSER: "/usr/local/bin/cursor-open" })).toBe(true);
    expect(shouldAutoOpen(undefined, false, { BROWSER: "/usr/local/bin/cursor-open" })).toBe(false);
    expect(shouldAutoOpen(true, false, { TERM_PROGRAM: "vscode" })).toBe(true);
    expect(shouldAutoOpen(false, true, { BROWSER: "/usr/local/bin/cursor-open" })).toBe(false);
  });

  it("stops after the idle timeout", async () => {
    const root = await fixture();
    const h = await startReviewServer({ rootDir: root, idleTimeoutMs: 50 });
    await expect(h.closed).resolves.toBeUndefined();
  });

  it("launches review for humans but keeps JSON, quiet, and filtered output scriptable", () => {
    expect(shouldLaunchReview({ tty: true })).toBe(true);
    expect(shouldLaunchReview({ tty: true, filtered: false })).toBe(true);
    expect(shouldLaunchReview({ tty: true, filtered: true })).toBe(false);
    expect(shouldLaunchReview({ tty: true, json: true })).toBe(false);
    expect(shouldLaunchReview({ tty: true, quiet: true })).toBe(false);
    expect(shouldLaunchReview({ tty: false })).toBe(false);
  });

  it("auto-runs review on a TTY and prints the requested view URL", async () => {
    const root = await fixture();
    const chunks: string[] = [];
    const output = {
      write: (chunk: string) => {
        chunks.push(String(chunk));
        return true;
      },
    } as unknown as NodeJS.WritableStream;

    let url = "";
    await runReview({
      rootDir: root,
      view: "board",
      output,
      onReady: (handle) => {
        url = reviewUrl(handle, "board");
        expect(url).toMatch(/\/t\/[0-9a-f]+\/board$/);
      },
    });

    const banner = chunks.join("");
    expect(banner).toContain("memo-log review is running");
    expect(banner).toContain(url);
    expect(banner).toContain("View:                     board");
  });
});
