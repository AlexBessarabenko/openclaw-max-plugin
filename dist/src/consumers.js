import { maxUpdateChatKey } from "./update-journal.js";
export const MAX_WEBHOOK_LANES = 4;
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000];
/** True when err or one of its causes (up to 5 deep) is the gateway drain refusal. */
export function isMaxGatewayDrainingError(err) {
    let current = err;
    for (let depth = 0; depth <= 5; depth++) {
        if (typeof current !== "object" || current === null)
            return false;
        if (current.name === "GatewayDrainingError")
            return true;
        current = current.cause;
    }
    return false;
}
export class MaxWebhookQueue {
    params;
    lanes = new Map();
    active = new Set();
    retryTimers = new Set();
    stopped = false;
    started = false;
    wake = null;
    constructor(params) {
        this.params = params;
    }
    /** Route handler side: persist already done; only buffer + wake the consumer. */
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
        this.notify();
    }
    /** Start the consumer. MUST be called from the account task (gateway.startAccount), not from an HTTP handler. */
    start() {
        if (this.started || this.stopped)
            return;
        this.started = true;
        void this.consumeLoop();
    }
    notify() {
        const w = this.wake;
        this.wake = null;
        w?.();
    }
    waitForWork() {
        if (this.stopped)
            return Promise.resolve();
        return new Promise((resolve) => {
            this.wake = resolve;
        });
    }
    hasRunnableLane() {
        for (const [chat, lane] of this.lanes) {
            if (!this.active.has(chat) && lane.length > 0)
                return true;
        }
        return false;
    }
    async consumeLoop() {
        const limit = this.params.maxLanes ?? MAX_WEBHOOK_LANES;
        while (!this.stopped) {
            if (!this.started)
                return;
            while (this.active.size < limit && this.hasRunnableLane()) {
                let picked = null;
                for (const [chat, lane] of [...this.lanes.entries()]) {
                    if (this.active.has(chat) || lane.length === 0)
                        continue;
                    picked = { chat, entry: lane.shift() };
                    if (lane.length === 0)
                        this.lanes.delete(chat);
                    break;
                }
                if (!picked)
                    break;
                this.active.add(picked.chat);
                void this.run(picked.chat, picked.entry);
            }
            await this.waitForWork();
        }
    }
    async run(chat, entry) {
        try {
            await this.params.handler(entry.update);
            await this.params.journal.complete(entry.key, entry.file).catch(() => { });
        }
        catch (err) {
            if (isMaxGatewayDrainingError(err)) {
                this.params.log?.warn?.(`[MAX] gateway draining; update queued for retry: ${err?.message ?? err}`);
                this.retryLater(chat, entry, 0);
            }
            else {
                this.params.log?.error?.(`[MAX] webhook update failed: ${err?.message ?? err}`);
                await this.params.journal.discard(entry.key, entry.file).catch(() => { });
            }
        }
        finally {
            this.active.delete(chat);
            this.notify();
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
            this.notify();
        }, delay);
        timer.unref?.();
        this.retryTimers.add(timer);
    }
    /** Stop timers; pending entries stay in the journal for the next start. */
    stop() {
        this.stopped = true;
        this.started = false;
        for (const t of this.retryTimers)
            clearTimeout(t);
        this.retryTimers.clear();
        this.notify();
    }
}
//# sourceMappingURL=consumers.js.map