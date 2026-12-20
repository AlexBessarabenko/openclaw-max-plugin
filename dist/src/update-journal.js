/**
 * Durable journal of MAX updates accepted via webhook: an update is written
 * before the HTTP ACK, survives a gateway restart or crash and is replayed on
 * startup; completion tombstones reject a redelivered update (MAX retries for
 * up to 8 hours).
 *
 * Layout: <stateDir>/max/inbox-<accountId>/ (0700)
 *   u-<seq>.json    one pending update (0600), deleted once handled
 *   completed.json  dedupe keys of handled updates with completion time
 *
 * Update bodies are conversation content and never reach the log.
 * Adapted from aspalagin/openclaw-max src/update-journal.ts (MIT).
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { writeJsonFileAtomically } from "openclaw/plugin-sdk/json-store";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
export const MAX_JOURNAL_COMPLETED_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_JOURNAL_COMPLETED_MAX_ENTRIES = 5000;
export const MAX_JOURNAL_PENDING_MAX_ENTRIES = 2000;
const ENTRY_FILE = /^u-(\d{13}-[0-9a-f]+)\.json$/;
const COMPLETED_FILE = "completed.json";
export function resolveMaxJournalDir(accountId) {
    const safeId = accountId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(resolveStateDir(), "max", `inbox-${safeId}`);
}
/** Stable dedupe key for an update; null when it cannot be derived. */
export function maxUpdateKey(update) {
    if (!update || typeof update !== "object")
        return "";
    const type = update.update_type;
    const msg = update.message;
    if (type === "message_callback") {
        if (update.callback?.callback_id)
            return `cb:${update.callback.callback_id}`;
    }
    if (type === "bot_started") {
        return `bs:${update.user?.user_id ?? update.chat_id ?? ""}:${update.timestamp ?? ""}`;
    }
    if (type === "message_removed" || type === "comment_removed") {
        return `${type}:${update.message_id ?? ""}:${update.chat_id ?? ""}:${update.timestamp ?? ""}`;
    }
    if (msg?.body?.mid) {
        const mid = String(msg.body.mid);
        // message_edited shares the mid with the original message: keep both, the
        // edit is not a duplicate of the original create.
        return type === "message_edited" ? `edit:${mid}:${msg.timestamp ?? update.timestamp ?? ""}` : `${type}:${mid}`;
    }
    try {
        return `h:${createHash("sha256").update(JSON.stringify(update)).digest("hex").slice(0, 32)}`;
    }
    catch {
        return "";
    }
}
/** Chat lane key for ordered processing within one conversation. */
export function maxUpdateChatKey(update) {
    const msg = update?.message;
    if (msg?.recipient?.chat_id != null)
        return `chat:${msg.recipient.chat_id}`;
    if (msg?.recipient?.user_id != null)
        return `user:${msg.recipient.user_id}`;
    if (update?.chat_id != null)
        return `chat:${update.chat_id}`;
    if (update?.user?.user_id != null)
        return `user:${update.user.user_id}`;
    return "global";
}
export class MaxUpdateJournal {
    dir;
    opts;
    completed = new Map();
    pendingByKey = new Map();
    seqCounter = 0;
    constructor(dir, opts = {}) {
        this.dir = dir;
        this.opts = opts;
    }
    now() {
        return this.opts.now?.() ?? Date.now();
    }
    async init() {
        await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
        await fs.chmod(this.dir, 0o700).catch(() => { });
        await this.loadCompleted();
        await this.indexPending();
        await this.prune();
    }
    async loadCompleted() {
        try {
            const raw = await fs.readFile(path.join(this.dir, COMPLETED_FILE), "utf8");
            const parsed = JSON.parse(raw);
            if (parsed && parsed.v === 1 && parsed.keys && typeof parsed.keys === "object") {
                for (const [k, ts] of Object.entries(parsed.keys)) {
                    if (typeof ts === "number")
                        this.completed.set(k, ts);
                }
            }
        }
        catch (err) {
            if (err?.code !== "ENOENT")
                this.opts.warn?.(`[MAX] journal completed file unreadable: ${err?.code ?? err}`);
        }
        this.pruneCompleted();
    }
    pruneCompleted() {
        const min = this.now() - MAX_JOURNAL_COMPLETED_TTL_MS;
        for (const [k, ts] of this.completed)
            if (ts < min)
                this.completed.delete(k);
        if (this.completed.size > MAX_JOURNAL_COMPLETED_MAX_ENTRIES) {
            const sorted = [...this.completed.entries()].sort((a, b) => a[1] - b[1]);
            for (const [k] of sorted.slice(0, this.completed.size - MAX_JOURNAL_COMPLETED_MAX_ENTRIES)) {
                this.completed.delete(k);
            }
        }
    }
    async saveCompleted() {
        this.pruneCompleted();
        const data = { v: 1, keys: Object.fromEntries(this.completed) };
        await writeJsonFileAtomically(path.join(this.dir, COMPLETED_FILE), data);
    }
    async readEntry(file) {
        try {
            const parsed = JSON.parse(await fs.readFile(path.join(this.dir, file), "utf8"));
            if (!parsed || parsed.v !== 1 || parsed.update == null)
                return null;
            const key = typeof parsed.key === "string" ? parsed.key : maxUpdateKey(parsed.update);
            return { file, key, update: parsed.update, receivedAt: parsed.receivedAt ?? 0 };
        }
        catch {
            return null;
        }
    }
    async indexPending() {
        let names = [];
        try {
            names = await fs.readdir(this.dir);
        }
        catch {
            return;
        }
        for (const name of names.filter((n) => ENTRY_FILE.test(n)).sort()) {
            const entry = await this.readEntry(name);
            if (!entry)
                continue;
            if (entry.key && this.completed.has(entry.key)) {
                await fs.unlink(path.join(this.dir, name)).catch(() => { });
                continue;
            }
            if (entry.key)
                this.pendingByKey.set(entry.key, name);
        }
    }
    async prune() {
        let names = [];
        try {
            names = (await fs.readdir(this.dir)).filter((n) => ENTRY_FILE.test(n)).sort();
        }
        catch {
            return;
        }
        const max = MAX_JOURNAL_PENDING_MAX_ENTRIES;
        if (names.length > max) {
            for (const name of names.slice(0, names.length - max)) {
                const entry = await this.readEntry(name);
                if (entry?.key)
                    this.pendingByKey.delete(entry.key);
                await fs.unlink(path.join(this.dir, name)).catch(() => { });
                this.opts.warn?.("[MAX] webhook journal pending cap reached; oldest entry dropped");
            }
        }
    }
    isCompleted(key) {
        return Boolean(key) && this.completed.has(key);
    }
    /** Persist an update before the webhook ACK. Returns the assigned key. */
    async append(update, key, fileOverride) {
        const k = key || maxUpdateKey(update);
        if (k && this.isCompleted(k)) {
            return { key: k, file: fileOverride ?? this.pendingByKey.get(k) ?? "" };
        }
        // A redelivery of an update still waiting in the queue keeps the original
        // pending file; the queue dedupes by key.
        const pending = k ? this.pendingByKey.get(k) : undefined;
        if (pending)
            return { key: k, file: pending };
        await this.prune();
        let file = fileOverride;
        if (file) {
            const parsed = path.basename(file);
            if (!ENTRY_FILE.test(parsed))
                throw new Error("invalid journal entry file");
            file = parsed;
        }
        else {
            const seq = `${String(this.now()).padStart(13, "0")}-${randomBytes(4).toString("hex")}`;
            file = `u-${seq}.json`;
        }
        const entry = { v: 1, seq: file.slice(2, -5), receivedAt: this.now(), key: k, update };
        await writeJsonFileAtomically(path.join(this.dir, file), entry);
        if (k)
            this.pendingByKey.set(k, file);
        return { key: k, file };
    }
    async listPending() {
        let names = [];
        try {
            names = (await fs.readdir(this.dir)).filter((n) => ENTRY_FILE.test(n)).sort();
        }
        catch {
            return [];
        }
        const out = [];
        for (const name of names) {
            const entry = await this.readEntry(name);
            if (!entry)
                continue;
            if (entry.key && this.completed.has(entry.key)) {
                await fs.unlink(path.join(this.dir, name)).catch(() => { });
                continue;
            }
            out.push(entry);
        }
        return out;
    }
    /** Mark an update handled: tombstone + delete the pending file. */
    async complete(key, file) {
        if (key) {
            this.completed.set(key, this.now());
            await this.saveCompleted();
        }
        const target = file ?? (key ? this.pendingByKey.get(key) : undefined);
        if (key)
            this.pendingByKey.delete(key);
        if (target)
            await fs.unlink(path.join(this.dir, path.basename(target))).catch(() => { });
    }
    /** Drop a pending file without a tombstone (permanent failure, no retry). */
    async discard(key, file) {
        const target = file ?? (key ? this.pendingByKey.get(key) : undefined);
        if (key)
            this.pendingByKey.delete(key);
        if (target)
            await fs.unlink(path.join(this.dir, path.basename(target))).catch(() => { });
    }
}
const openJournals = new Map();
export function openMaxUpdateJournal(params) {
    const dir = params.dir ?? resolveMaxJournalDir(params.accountId);
    let existing = openJournals.get(dir);
    if (!existing) {
        existing = (async () => {
            const journal = new MaxUpdateJournal(dir, { now: params.now, warn: params.warn });
            await journal.init();
            return journal;
        })();
        openJournals.set(dir, existing);
    }
    return existing;
}
export function resetMaxUpdateJournalForTests() {
    openJournals.clear();
}
//# sourceMappingURL=update-journal.js.map