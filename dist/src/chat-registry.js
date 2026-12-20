/**
 * Lightweight persistent registry of MAX chats seen by the bot, per account.
 * Used for owner event notifications, directory listing and recovery of
 * `message_created` updates that arrive without a message body.
 */
import path from "node:path";
import { loadJsonFile, writeJsonFileAtomically } from "openclaw/plugin-sdk/json-store";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
export function resolveMaxChatRegistryPath(accountId) {
    const safeId = accountId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(resolveStateDir(), "max", `chats-${safeId}.json`);
}
const cache = new Map();
const chains = new Map();
function load(accountId) {
    const cached = cache.get(accountId);
    if (cached)
        return cached;
    const raw = loadJsonFile(resolveMaxChatRegistryPath(accountId));
    const state = {
        chats: raw && typeof raw === "object" && raw.chats && typeof raw.chats === "object" ? raw.chats : {},
    };
    cache.set(accountId, state);
    return state;
}
function serialize(accountId, run) {
    const prev = chains.get(accountId) ?? Promise.resolve();
    const next = prev.then(run, run);
    chains.set(accountId, next);
    return next;
}
export function resetMaxChatRegistryForTests() {
    cache.clear();
    chains.clear();
}
export function getMaxChatRegistry(accountId) {
    return load(accountId);
}
export async function upsertMaxChat(accountId, entry) {
    await serialize(accountId, async () => {
        const state = load(accountId);
        const key = String(entry.chatId);
        const prev = state.chats[key];
        const now = Date.now();
        state.chats[key] = {
            chatId: entry.chatId,
            type: entry.type,
            ...(entry.title ?? prev?.title ? { title: entry.title ?? prev?.title } : {}),
            addedAt: prev?.addedAt ?? now,
            ...(entry.lastInboundAt ?? prev?.lastInboundAt
                ? { lastInboundAt: entry.lastInboundAt ?? prev?.lastInboundAt }
                : {}),
            ...(entry.removedAt ? { removedAt: entry.removedAt } : {}),
        };
        await writeJsonFileAtomically(resolveMaxChatRegistryPath(accountId), state);
    });
}
export async function markMaxChatRemoved(accountId, chatId) {
    await serialize(accountId, async () => {
        const state = load(accountId);
        const key = String(chatId);
        const prev = state.chats[key];
        state.chats[key] = {
            chatId,
            type: prev?.type ?? "chat",
            ...(prev?.title ? { title: prev.title } : {}),
            addedAt: prev?.addedAt ?? Date.now(),
            removedAt: Date.now(),
        };
        await writeJsonFileAtomically(resolveMaxChatRegistryPath(accountId), state);
    });
}
/** Most recently active dialogs, newest first. */
export function recentMaxDialogs(accountId, limit = 3) {
    const state = load(accountId);
    return Object.values(state.chats)
        .filter((e) => e.type === "dialog" && e.removedAt == null)
        .sort((a, b) => (b.lastInboundAt ?? b.addedAt ?? 0) - (a.lastInboundAt ?? a.addedAt ?? 0))
        .slice(0, limit)
        .map((e) => e.chatId);
}
//# sourceMappingURL=chat-registry.js.map