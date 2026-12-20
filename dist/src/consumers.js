import { maxUpdateChatKey } from "./update-journal.js";
export const MAX_WEBHOOK_LANES = 4;
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000];
function isGatewayDraining(err) {
    const name = String(err?.name ?? "");
    const code = String(err?.code ?? "");
    const msg = String(err?.message ?? "");
    return (/GatewayDraining|DrainingError/i.test(name) ||
        /GATEWAY_DRAINING/i.test(code) ||
        /draining|admission closed|gateway.*closing/i.test(msg));
}
export class MaxWebhookQueue {
    params;
    lanes = new Map();
    active = new Set();
    retryTimers = new Set();
    stopped = false;
    constructor(params) {
        this.params = params;
    }
    /** Add one entry (already persisted in the journal) to its chat lane. */
    enqueue(entry) {
        if (this.stopped || !entry.key)
            return;
        if (this.params.journal.isCompleted(entry.key)) {
            void this.params.journal.complete(entry.key, entry.file).catch(() => { });
            return;
        }
        const chat = maxUpdateChatKey(entry.update);
        const lane = this.lanes.get(chat) ?? [];
        if (lane.some((e) => e.key === entry.key))
            return;
        lane.push(entry);
        this.lanes.set(chat, lane);
        this.pump();
    }
    pump() {
        if (this.stopped)
            return;
        const limit = this.params.maxLanes ?? MAX_WEBHOOK_LANES;
        while (this.active.size < limit) {
            let picked = null;
            for (const [chat, lane] of this.lanes) {
                if (this.active.has(chat))
                    continue;
                if (lane.length > 0) {
                    picked = { chat, entry: lane.shift() };
                    if (lane.length === 0)
                        this.lanes.delete(chat);
                    break;
                }
            }
            if (!picked)
                return;
            this.active.add(picked.chat);
            void this.run(picked.chat, picked.entry);
        }
    }
    async run(chat, entry) {
        try {
            await this.params.handler(entry.update);
            await this.params.journal.complete(entry.key, entry.file).catch(() => { });
        }
        catch (err) {
            if (isGatewayDraining(err)) {
                this.params.log?.warn?.(`[MAX] gateway draining; update queued for retry: ${err?.message ?? err}`);
                this.retryLater(chat, entry, 0);
                return;
            }
            this.params.log?.error?.(`[MAX] webhook update failed: ${err?.message ?? err}`);
            await this.params.journal.discard(entry.key, entry.file).catch(() => { });
        }
        finally {
            this.active.delete(chat);
            this.pump();
        }
    }
    retryLater(chat, entry, attempt) {
        if (this.stopped)
            return;
        const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
        const timer = setTimeout(() => {
            this.retryTimers.delete(timer);
            if (this.stopped)
                return;
            const lane = this.lanes.get(chat) ?? [];
            lane.unshift(entry);
            this.lanes.set(chat, lane);
            this.pump();
        }, delay);
        timer.unref?.();
        this.retryTimers.add(timer);
    }
    /** Stop timers; pending entries stay in the journal for the next start. */
    stop() {
        this.stopped = true;
        for (const t of this.retryTimers)
            clearTimeout(t);
        this.retryTimers.clear();
    }
}
//# sourceMappingURL=consumers.js.map