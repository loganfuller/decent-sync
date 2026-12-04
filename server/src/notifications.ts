import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import pg from "pg";
import { CONFIG } from "./config.module.js";
import type { Config } from "./config.js";
import { listenerConfig } from "./database.js";
import type { Prisma } from "./generated/prisma/client.js";

/**
 * The channels on which a server instance tells every instance of a change
 * they may have to act on (ADR-0016), each with its payload:
 *
 * - `machine_access`, a Machine's id: who may stay connected for it has
 *   changed, as when a hello was accepted, replacing the previous
 *   connection, its token was reissued, or hardware was dismissed for it;
 * - `library_changes`, a Location's id: what the Library offers there, or
 *   what its tablets must be written, has changed; or a Library item's id:
 *   its content changed in the management interface, which every
 *   Location's tablets may hold; or a Machine's id: its Shots were credited
 *   to other Locations, or handed over to it from a Pending Machine, so
 *   count against the weights those Locations' tablets hold; or a tablet's
 *   id: Shots its index listed were linked to the batches they name;
 * - `machine_locations`, a Machine's id: the Location it is at now has
 *   changed, or its sharing was turned off or on, so its tablet's Library is
 *   to be taken in afresh, or no longer; or its hardware was entered, so its
 *   model may have changed, and with it what its tablet may be written
 *   (#588);
 * - `settings_edits`, a Machine's id: a Settings Edit was made for the
 *   connection holding it, which its instance is to send;
 * - `software_actions`, a Machine's id: a Software Action was made for the
 *   connection holding it, which its instance is to send (ADR-0034);
 * - `shot_edits`, a tablet's id: an edit of a Shot that tablet holds was
 *   made through the server (ADR-0031), which the instance holding its
 *   connection is to write to it;
 * - `live_views`, a Machine's id: a Live View of it opened or closed, so the
 *   instance holding its connection checks whether its plugin is to stream
 *   (ADR-0024);
 * - `live_frames`, a live frame the instance holding its Machine's
 *   connection relays to every instance's Live Views of it
 *   (`relayedLiveFrame`), sent outside any transaction: nothing waits on it,
 *   and one lost costs nothing, as the next replaces it;
 * - `question_stops`, a Question's id: its tablet asked for it to be
 *   stopped (ticket #772), which the instance answering it does. The
 *   Question's row holds that it was asked (`stop_asked_at`), which that
 *   instance reads after listening anew;
 * - `held_weights`, a tablet's id: a weight its record of a batch holds was
 *   held back, or a Shot of its was stored while one is (ticket #782,
 *   ADR-0037), which each instance then judges (`HeldWeights`). The rows
 *   hold what is held back (`tablet_bean_batches.weight_held_back`), which
 *   an instance reads as it starts and after listening anew.
 */
export type Channel = "machine_access" | "library_changes" | "machine_locations" | "settings_edits" | "software_actions" | "shot_edits" | "live_views" | "live_frames" | "question_stops" | "held_weights";

const CHANNELS: readonly Channel[] = ["machine_access", "library_changes", "machine_locations", "settings_edits", "software_actions", "shot_edits", "live_views", "live_frames", "question_stops", "held_weights"];
const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

/**
 * Tells every instance of a change, with PostgreSQL NOTIFY inside the
 * transaction making it, so it is delivered only once that commits.
 */
export async function notify(tx: Prisma.TransactionClient, channel: Channel, payload: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_notify(${channel}, ${payload})`;
}

/**
 * Listens for those notifications on one connection of its own, which an
 * instance needs whatever the number of channels. A listener is called with
 * a notification's payload, or with null after (re)connecting, when
 * notifications may have been missed and everything they would have said
 * should be checked again.
 */
@Injectable()
export class Notifications implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("Notifications");
  private readonly listeners = new Map<Channel, Set<(payload: string | null) => void>>(CHANNELS.map((channel) => [channel, new Set()]));
  private client: pg.Client | undefined;
  /** A client still connecting or starting to listen, ended on shutdown so it cannot outlive it. */
  private connecting: pg.Client | undefined;
  private retryMs = MIN_RETRY_MS;
  private retryTimer: NodeJS.Timeout | undefined;
  private checkTimer: NodeJS.Timeout | undefined;
  private closing = false;

  constructor(@Inject(CONFIG) private readonly config: Config) {}

  subscribe(channel: Channel, listener: (payload: string | null) => void): void {
    this.listeners.get(channel)!.add(listener);
  }

  async onModuleInit(): Promise<void> {
    await this.listen();
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.checkTimer);
    await Promise.all([this.client?.end().catch(() => {}), this.connecting?.end().catch(() => {})]);
  }

  private async listen(): Promise<void> {
    // A connect that hangs, or a connection lost without a reset, fails in time, so it is retried (`database.ts`).
    const client = new pg.Client(listenerConfig(this.config.databaseUrl));
    client.on("notification", (message) => {
      const listeners = this.listeners.get(message.channel as Channel);
      if (listeners && message.payload) for (const listener of listeners) listener(message.payload);
    });
    client.on("error", (error) => this.lost(client, error.message));
    client.on("end", () => this.lost(client, "the connection ended"));
    this.connecting = client;
    try {
      await client.connect();
      for (const channel of CHANNELS) await client.query(`LISTEN ${channel}`);
    } catch (error) {
      this.lost(client, error instanceof Error ? error.message : String(error));
      return;
    } finally {
      this.connecting = undefined;
    }
    // Shut down between connecting and here: shutdown saw neither field set, so this ends it.
    if (this.closing) return void (await client.end().catch(() => {}));
    this.client = client;
    this.retryMs = MIN_RETRY_MS;
    this.check(client);
    // Anything sent while not listening was missed.
    for (const listeners of this.listeners.values()) for (const listener of listeners) listener(null);
  }

  /**
   * Checks once a heartbeat interval, as the server hears from each tablet,
   * that the listening connection is still answered, and takes it for lost
   * once a check outlasts the listener's query timeout. TCP keepalive sees
   * only the first hop, so through a pooler or proxy that stays up while the
   * database behind it went silent (ADR-0016), it would go on listening to
   * nothing. The check listens again on a channel it listens on, which
   * changes nothing, so its last statement still shows the connection as the
   * listener in `pg_stat_activity`.
   */
  private check(client: pg.Client): void {
    this.checkTimer = setTimeout(() => {
      client.query(`LISTEN ${CHANNELS[0]}`).then(
        () => {
          if (!this.closing && this.client === client) this.check(client);
        },
        (error: unknown) => this.lost(client, error instanceof Error ? error.message : String(error)),
      );
    }, this.config.heartbeatIntervalMs);
  }

  private lost(client: pg.Client, reason: string): void {
    // Shutdown ends the clients itself; a client already lost, or replaced, says nothing more.
    if (this.closing || (client !== this.client && client !== this.connecting)) return;
    this.client = undefined;
    clearTimeout(this.checkTimer);
    client.end().catch(() => {});
    if (this.retryTimer) return;
    this.logger.warn(
      `Not listening for access changes, Library changes, moves or Settings Edits (${reason}); retrying in ${this.retryMs / 1000} s. Heartbeats still check every connection, a tablet that reconnects is written what it lacks, and Settings Edits made meanwhile are sent, and Stops asked meanwhile reach their Questions, once listening again. Live Views show nothing new until then.`,
    );
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.listen();
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }
}
