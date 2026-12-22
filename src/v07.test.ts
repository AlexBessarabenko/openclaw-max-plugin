import { createServer } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCheckedFetch,
  maxApiRequest,
  MaxApiError,
  MaxApiResultError,
} from "./api.js";
import { toMaxMarkdown } from "./format.js";
import { safeMaxMediaFilename } from "./media-temp.js";
import { acquireMaxConsumerLeases } from "./consumer-lease.js";
import { MaxUpdateJournal, maxUpdateKey } from "./update-journal.js";
import { MaxWebhookQueue } from "./consumers.js";
import { sendMaxComment } from "./comments.js";
import { resolveAccount } from "../channel.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("MAX API response validation", () => {
  it("treats HTTP 200 success:false as a failure with a sanitized message", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ success: false, code: "proto.payload", message: "secret user text" }),
    );
    const wrapped = createCheckedFetch(fetchMock as any);
    await expect(wrapped("https://platform-api2.max.ru/messages", { method: "POST" })).rejects.toThrow(
      /POST \/messages → 200 success=false \(code=proto\.payload\)/,
    );
    await expect(wrapped("https://platform-api2.max.ru/messages", { method: "POST" })).rejects.not.toThrow(/secret user text/);
  });

  it("throws MaxApiError with Retry-After for non-2xx", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: "too.many" }, 429, { "retry-after": "2" }));
    await expect(
      maxApiRequest({ fetchImpl: fetchMock as any, baseUrl: "https://x.max.ru", method: "POST", path: "/messages", attempts: 1 }),
    ).rejects.toMatchObject({ status: 429, retryAfterMs: 2000 });
  });

  it("never retries a non-idempotent POST on 500/timeout, but retries GET", async () => {
    const postFetch = vi.fn(async () => jsonResponse({}, 500));
    await expect(
      maxApiRequest({ fetchImpl: postFetch as any, baseUrl: "https://x.max.ru", method: "POST", path: "/messages" }),
    ).rejects.toBeInstanceOf(MaxApiError);
    expect(postFetch).toHaveBeenCalledTimes(1);

    const getFetch = vi.fn(async () => jsonResponse({}, 503));
    await expect(
      maxApiRequest({ fetchImpl: getFetch as any, baseUrl: "https://x.max.ru", method: "GET", path: "/me", attempts: 2 }),
    ).rejects.toBeInstanceOf(MaxApiError);
    expect(getFetch).toHaveBeenCalledTimes(2);
  });

  it("retries POST on definite 429", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ code: "too.many" }, 429, { "retry-after": "0" }))
      .mockResolvedValueOnce(jsonResponse({ message: { body: { mid: "m1" } } }));
    const res = await maxApiRequest({
      fetchImpl: fetchMock as any,
      baseUrl: "https://x.max.ru",
      method: "POST",
      path: "/messages",
      body: { text: "hi" },
    });
    expect(res.message.body.mid).toBe("m1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry success:false", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ success: false, code: "proto.payload" }));
    await expect(
      maxApiRequest({ fetchImpl: fetchMock as any, baseUrl: "https://x.max.ru", method: "POST", path: "/messages", attempts: 3 }),
    ).rejects.toBeInstanceOf(MaxApiResultError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("MAX markdown dialect", () => {
  it("converts headings, rules, highlight and underline outside code", () => {
    const out = toMaxMarkdown("## Заголовок\n\n---\n\n==важно== и <u>текст</u>\n\n`==код==`", { tableMode: "auto" });
    expect(out).toContain("# Заголовок");
    expect(out).toContain("───");
    expect(out).toContain("^^важно^^");
    expect(out).toContain("++текст++");
    expect(out).toContain("`==код==`");
  });

  it("renders narrow tables as code and wide tables as bullets", () => {
    const narrow = "| a | b |\n|---|---|\n| 1 | 2 |";
    expect(toMaxMarkdown(narrow, { tableMode: "auto" })).toContain("```");
    const wide = `| column one | column two | column three |\n|---|---|---|\n| ${"x".repeat(20)} | ${"y".repeat(20)} | z |`;
    const out = toMaxMarkdown(wide, { tableMode: "auto" });
    expect(out).not.toContain("```");
    expect(out).toContain("•");
  });

  it("respects explicit table modes", () => {
    const table = "| a | b |\n|---|---|\n| 1 | 2 |";
    expect(toMaxMarkdown(table, { tableMode: "off" })).toBe(table);
    expect(toMaxMarkdown(table, { tableMode: "bullets" })).not.toContain("```");
    expect(toMaxMarkdown(table, { tableMode: "code" })).toContain("```");
  });
});

describe("safe media filenames", () => {
  it("strips path traversal and control characters", () => {
    expect(safeMaxMediaFilename("../../etc/passwd")).toBe("passwd");
    expect(safeMaxMediaFilename("C:\\Users\\x\\report.pdf")).toBe("report.pdf");
    expect(safeMaxMediaFilename("..")).toBe("file");
    expect(safeMaxMediaFilename("a\u0000b?.txt")).toBe("ab_.txt");
  });
});

describe("multi-account config and token files", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "max-cfg-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("resolves a named account, inherits defaults and reads tokenFile/webhookSecretFile", () => {
    const tokenFile = path.join(dir, "token");
    const secretFile = path.join(dir, "whsec");
    fs.writeFileSync(tokenFile, "file-token\n", { mode: 0o600 });
    fs.writeFileSync(secretFile, "wh-secret\n", { mode: 0o600 });
    const cfg: any = {
      channels: {
        max: {
          enabled: true,
          allowFrom: ["111"],
          token: "default-token",
          webhookUrl: "https://gw.example/max/webhook",
          accounts: {
            second: { tokenFile, webhookSecretFile: secretFile, allowFrom: ["222"], transport: "webhook" },
          },
        },
      },
    };
    const def = resolveAccount(cfg, "default");
    expect(def.token).toBe("default-token");
    expect(def.transport).toBe("webhook");
    expect(def.webhookPath).toBe("/max/webhook");
    const second = resolveAccount(cfg, "second");
    expect(second.token).toBe("file-token");
    expect(second.tokenSource).toBe("file");
    expect(second.webhookSecret).toBe("wh-secret");
    expect(second.allowFrom).toEqual(["222"]);
    expect(second.webhookPath).toBe("/max/webhook/second");
  });

  it("rejects symlinked token files", () => {
    const real = path.join(dir, "real");
    const link = path.join(dir, "link");
    fs.writeFileSync(real, "tok");
    fs.symlinkSync(real, link);
    const cfg: any = { channels: { max: { tokenFile: link } } };
    expect(resolveAccount(cfg, "default").token).toBe("");
  });
});

describe("webhook journal and ordered queue", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "max-journal-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("persists before ACK, replays pending and rejects completed redelivery", async () => {
    const journal = new MaxUpdateJournal(dir);
    await journal.init();
    const update = { update_type: "message_created", message: { body: { mid: "m-1" }, recipient: { chat_id: 10 } } };
    const key = maxUpdateKey(update);
    const first = await journal.append(update, key);
    // redelivery while pending keeps the same file
    const again = await journal.append(update, key);
    expect(again.file).toBe(first.file);
    expect((await journal.listPending()).map((e) => e.key)).toEqual([key]);

    const reopened = new MaxUpdateJournal(dir);
    await reopened.init();
    expect((await reopened.listPending()).map((e) => e.update.message.body.mid)).toEqual(["m-1"]);
    await reopened.complete(key, first.file);
    expect(reopened.isCompleted(key)).toBe(true);
    expect(await reopened.listPending()).toHaveLength(0);

    const third = await reopened.append(update, key);
    expect(third.file).toBe("");
  });

  it("processes one chat in order, different chats in parallel", async () => {
    const journal = new MaxUpdateJournal(dir);
    await journal.init();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const queue = new MaxWebhookQueue({
      journal,
      handler: async (u: any) => {
        order.push(`start:${u.id}`);
        if (u.id === "a1") await gate;
        order.push(`end:${u.id}`);
      },
    });
    for (const [id, chat] of [["a1", 1], ["a2", 1], ["b1", 2]] as const) {
      const update = { id, update_type: "message_created", message: { body: { mid: id }, recipient: { chat_id: chat } } };
      const key = maxUpdateKey(update);
      const entry = await journal.append(update, key);
      queue.enqueue({ key, file: entry.file, update });
    }
    queue.start();
    await new Promise((r) => setTimeout(r, 20));
    // a2 must wait for a1 (same chat); b1 runs in parallel
    expect(order).toContain("start:a1");
    expect(order).toContain("start:b1");
    expect(order).not.toContain("start:a2");
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(order.indexOf("end:a1")).toBeLessThan(order.indexOf("start:a2"));
    expect(await journal.listPending()).toHaveLength(0);
    queue.stop();
  });

  it("keeps the entry pending on gateway draining and retries later", async () => {
    vi.useFakeTimers();
    const journal = new MaxUpdateJournal(dir);
    await journal.init();
    const update = { update_type: "message_created", message: { body: { mid: "m-drain" }, recipient: { chat_id: 5 } } };
    const key = maxUpdateKey(update);
    const entry = await journal.append(update, key);
    let calls = 0;
    const queue = new MaxWebhookQueue({
      journal,
      handler: async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error("draining"), { name: "GatewayDrainingError" });
      },
    });
    queue.enqueue({ key, file: entry.file, update });
    queue.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toBe(1);
    expect(await journal.listPending()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2500);
    expect(calls).toBe(2);
    expect(await journal.listPending()).toHaveLength(0);
    queue.stop();
    vi.useRealTimers();
  });
});

describe("consumer lease", () => {
  it("is exclusive and released afterwards", async () => {
    const key = `test:${process.pid}:${Date.now()}:${Math.random()}`;
    const release = await acquireMaxConsumerLeases([{ key, label: "bot" }]);
    await expect(acquireMaxConsumerLeases([{ key, label: "bot" }])).rejects.toThrow(/consumer lock unavailable/);
    await release();
    const release2 = await acquireMaxConsumerLeases([{ key, label: "bot" }]);
    await release2();
    void createServer;
  });
});

describe("comments wire format", () => {
  it("posts text to /messages/{post}/comments and returns its mid", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ success: true, message: { body: { mid: "c-1" } } }),
    );
    const mid = await sendMaxComment(
      { fetchImpl: fetchMock as any, apiBaseUrl: "https://x.max.ru", token: "tok" },
      "post-1",
      "## Привет\n\n==важно==",
    );
    expect(mid).toBe("c-1");
    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe("https://x.max.ru/messages/post-1/comments");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body);
    expect(body.format).toBe("markdown");
    expect(body.text).toContain("# Привет");
    expect(body.text).toContain("^^важно^^");
  });

  it("rejects empty or oversized comment text before calling the API", async () => {
    const fetchMock = vi.fn();
    await expect(
      sendMaxComment({ fetchImpl: fetchMock as any, apiBaseUrl: "https://x.max.ru", token: "t" }, "p", "   "),
    ).rejects.toThrow(/1–4000/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
