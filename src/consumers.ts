/**
 * Ordered per-chat inbound queue for webhook updates, backed by the durable
 * update journal: updates of one chat are processed strictly in arrival order,
 * up to MAX_WEBHOOK_LANES chats in parallel. A gateway-draining refusal keeps
 * the entry pending and retries after the gateway returns; other processing
 * errors are logged and the entry is completed (no infinite retry loop).
 */
import type { MaxUpdateJournal } from "./update-journal.js";
import { maxUpdateChatKey } from "./update-journal.js";

export const MAX_WEBHOOK_LANES = 4;
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000];

export type WebhookQueueEntry = { key: string; file?: string; update: any };
export type WebhookHandler = (update: any) => Promise<void>;

function isGatewayDraining(err: any): boolean {
  const name = String(err?.name ?? "");
  const code = String(err?.code ?? "");
  const msg = String(err?.message ?? "");
  return (
    /GatewayDraining|DrainingError/i.test(name) ||
    /GATEWAY_DRAINING/i.test(code) ||
    /draining|admission closed|gateway.*closing/i.test(msg)
  );
}

export class MaxWebhookQueue {
  private lanes = new Map<string, WebhookQueueEntry[]>();
  private active = new Set<string>();
  private retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(
    private readonly params: {
      journal: MaxUpdateJournal;
      handler: WebhookHandler;
      log?: { info?: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void };
      maxLanes?: number;
      drainSignal?: AbortSignal;
    },
  ) {}

  /** Add one entry (already persisted in the journal) to its chat lane. */
  enqueue(entry: WebhookQueueEntry): void {
    if (this.stopped || !entry.key) return;
    if (this.params.journal.isCompleted(entry.key)) {
      void this.params.journal.complete(entry.key, entry.file).catch(() => {});
      return;
    }
    const chat = maxUpdateChatKey(entry.update);
    const lane = this.lanes.get(chat) ?? [];
    if (lane.some((e) => e.key === entry.key)) return;
    lane.push(entry);
    this.lanes.set(chat, lane);
    this.pump();
  }

  private pump(): void {
    if (this.stopped) return;
    const limit = this.params.maxLanes ?? MAX_WEBHOOK_LANES;
    while (this.active.size < limit) {
      let picked: { chat: string; entry: WebhookQueueEntry } | null = null;
      for (const [chat, lane] of this.lanes) {
        if (this.active.has(chat)) continue;
        if (lane.length > 0) {
          picked = { chat, entry: lane.shift()! };
          if (lane.length === 0) this.lanes.delete(chat);
          break;
        }
      }
      if (!picked) return;
      this.active.add(picked.chat);
      void this.run(picked.chat, picked.entry);
    }
  }

  private async run(chat: string, entry: WebhookQueueEntry): Promise<void> {
    try {
      await this.params.handler(entry.update);
      await this.params.journal.complete(entry.key, entry.file).catch(() => {});
    } catch (err: any) {
      if (isGatewayDraining(err)) {
        this.params.log?.warn?.(`[MAX] gateway draining; update queued for retry: ${err?.message ?? err}`);
        this.retryLater(chat, entry, 0);
        return;
      }
      this.params.log?.error?.(`[MAX] webhook update failed: ${err?.message ?? err}`);
      await this.params.journal.discard(entry.key, entry.file).catch(() => {});
    } finally {
      this.active.delete(chat);
      this.pump();
    }
  }

  private retryLater(chat: string, entry: WebhookQueueEntry, attempt: number): void {
    if (this.stopped) return;
    const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      if (this.stopped) return;
      const lane = this.lanes.get(chat) ?? [];
      lane.unshift(entry);
      this.lanes.set(chat, lane);
      this.pump();
    }, delay);
    timer.unref?.();
    this.retryTimers.add(timer);
  }

  /** Stop timers; pending entries stay in the journal for the next start. */
  stop(): void {
    this.stopped = true;
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
  }
}
