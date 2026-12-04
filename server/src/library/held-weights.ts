import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { Notifications } from "../notifications.js";
import { PrismaService } from "../prisma.service.js";
import { judgeHeldWeights, tabletsHoldingWeights } from "./bean-batches.js";

/** How long after a judgement failed it is tried again. */
const HELD_WEIGHTS_RETRY_MS = 5_000;
/** How much later than a weight is due it is judged, so that PostgreSQL's clock, which decides, has passed it. */
const HELD_WEIGHTS_MARGIN_MS = 50;

/**
 * Judges the weights held back on tablets' records of Bean Batches
 * (ADR-0037, `judgeHeldWeights` in bean-batches.ts): a weight lower than
 * the one known that no stored Shot of its tablet yet explains as DYE2's own
 * subtraction of a dose. Told that a tablet has one, or that a Shot of such
 * a tablet was stored (`held_weights`), it judges that tablet's at once, and
 * again when the next is due, so one a Shot explains enters nothing and one
 * none explains in WEIGHT_HELD_BACK_MS is a weight entered. On every
 * instance, as the tablet may have disconnected or its instance gone, each
 * weight decided once under its tablet's lock. What is held back is in
 * PostgreSQL, so an instance reads every tablet with one as it starts, and
 * after it listens anew, and its timers hold nothing another instance
 * lacks. A judgement or a read that fails is logged and tried again.
 */
@Injectable()
export class HeldWeights implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger("HeldWeights");
  /** The next judgement of each tablet with a weight held back. */
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** The judgements in progress, which shutdown waits for. */
  private readonly running = new Set<Promise<void>>();
  /** The next read of every tablet with a weight held back, after one failed. */
  private retry: NodeJS.Timeout | undefined;
  private started = false;
  private stopped = false;

  constructor(
    private readonly prisma: PrismaService,
    notifications: Notifications,
  ) {
    notifications.subscribe("held_weights", (tabletId) => {
      if (!this.started || this.stopped) return;
      if (tabletId === null) this.track(this.all());
      else this.judgeIn(tabletId, 0);
    });
  }

  onApplicationBootstrap(): void {
    this.started = true;
    this.track(this.all());
  }

  /** Runs before the database disconnects: stops the timers, and lets the judgements in progress finish. */
  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retry);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.all(this.running);
  }

  private track(work: Promise<void>): void {
    this.running.add(work);
    void work.finally(() => this.running.delete(work));
  }

  /** Judges every tablet with a weight held back: those held back before this instance started, or while it was not listening. */
  private async all(): Promise<void> {
    try {
      for (const tabletId of await tabletsHoldingWeights(this.prisma)) this.judgeIn(tabletId, 0);
    } catch (error) {
      this.logger.error(`Could not read the tablets with a Bean Batch's weight held back; trying again in ${HELD_WEIGHTS_RETRY_MS / 1000} s: ${String(error)}`);
      if (this.stopped) return;
      clearTimeout(this.retry);
      this.retry = setTimeout(() => this.track(this.all()), HELD_WEIGHTS_RETRY_MS);
    }
  }

  /** Judges the tablet's weights in `delayMs`, in place of a judgement of them due later. */
  private judgeIn(tabletId: string, delayMs: number): void {
    if (this.stopped) return;
    clearTimeout(this.timers.get(tabletId));
    this.timers.set(
      tabletId,
      setTimeout(() => {
        this.timers.delete(tabletId);
        this.track(this.judge(tabletId));
      }, delayMs),
    );
  }

  private async judge(tabletId: string): Promise<void> {
    let next: number | null;
    try {
      next = await judgeHeldWeights(this.prisma, tabletId);
    } catch (error) {
      this.logger.error(`Could not judge the weights held back on tablet ${tabletId}; trying again in ${HELD_WEIGHTS_RETRY_MS / 1000} s: ${String(error)}`);
      next = HELD_WEIGHTS_RETRY_MS;
    }
    // One told of meanwhile is judged sooner, and stands.
    if (next !== null && !this.timers.has(tabletId)) this.judgeIn(tabletId, Math.max(0, next) + HELD_WEIGHTS_MARGIN_MS);
  }
}
