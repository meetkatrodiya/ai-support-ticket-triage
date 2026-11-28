import type { Logger } from 'pino';
import type { Db } from '../db/client.ts';
import type { Embedder } from '../embeddings/types.ts';
import type { LlmProvider } from '../llm/types.ts';
import type { BreakerState, CircuitBreaker } from './circuitBreaker.ts';
import { claimNextTicket, releaseClaimForShutdown, type Claim, type WorkerId } from './claim.ts';
import {
  processTicket,
  type DuplicateSettings,
  type ProviderSignal,
  type WorkerSettings,
} from './processTicket.ts';

export interface RunnerSettings extends WorkerSettings {
  /** Parallel slots. Each claims one ticket only when free, so a lease starts when work starts. */
  readonly concurrency: number;
  readonly pollIntervalMs: number;
  readonly leaseSeconds: number;
  readonly shutdownTimeoutMs: number;
  /** First wait after a database error while claiming; doubles up to 30s. */
  readonly dbErrorBackoffBaseMs: number;
}

export interface RunnerOptions {
  readonly db: Db;
  readonly provider: LlmProvider;
  readonly workerId: WorkerId;
  readonly log: Logger;
  readonly breaker: CircuitBreaker;
  readonly settings: RunnerSettings;
  readonly random: () => number;
  readonly now: () => number;
  /** Duplicate detection runs only when an embedder is given. */
  readonly embedder?: Embedder;
  readonly duplicates?: DuplicateSettings;
  /** Injected in tests to simulate database errors. */
  readonly claim?: typeof claimNextTicket;
}

const MAX_DB_ERROR_BACKOFF_MS = 30_000;

/**
 * Runs `concurrency` slots. Each slot loops: ask the circuit breaker, claim one ticket, process it.
 * Claiming one at a time (rather than a batch processed serially) matters: a batched ticket's lease
 * would keep running while it waits its turn, and another worker could take it over.
 */
export class WorkerRunner {
  private running = false;
  private slots: Promise<void>[] = [];
  private readonly inFlight = new Map<string, Claim>();
  /** Wakes slots that are waiting between polls. */
  private readonly wake = new AbortController();
  /** Cancels provider calls still running after the shutdown timeout. */
  private readonly cancelCalls = new AbortController();
  private readonly claim: typeof claimNextTicket;

  constructor(private readonly options: RunnerOptions) {
    this.claim = options.claim ?? claimNextTicket;
  }

  get breakerState(): BreakerState {
    return this.options.breaker.state;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.slots = Array.from({ length: this.options.settings.concurrency }, (_, i) =>
      this.runSlot(i),
    );
    this.options.log.info(
      { concurrency: this.options.settings.concurrency, model: this.options.provider.model },
      'worker.started',
    );
  }

  /**
   * Graceful shutdown: stop claiming, let in-flight tickets finish within the timeout, then hand any
   * that are left back to the queue (attempt refunded) and cancel their calls. A cancelled call's
   * late write is fenced out, so releasing early is always safe.
   */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.wake.abort();
    this.options.log.info({ inFlight: this.inFlight.size }, 'worker.stopping');

    const allSlots = Promise.all(this.slots);
    const finished = await Promise.race([
      allSlots.then(() => true),
      delay(this.options.settings.shutdownTimeoutMs).then(() => false),
    ]);

    if (!finished) {
      for (const claim of this.inFlight.values()) {
        const released = await releaseClaimForShutdown(
          this.options.db,
          claim,
          this.options.workerId,
        );
        this.options.log.warn(
          { ticketId: claim.ticket.id, released },
          'ticket.released_on_shutdown',
        );
      }
      this.cancelCalls.abort();
      await allSlots;
    }
    this.options.log.info('worker.stopped');
  }

  private async runSlot(slot: number): Promise<void> {
    const { breaker, settings, log } = this.options;
    let consecutiveDbErrors = 0;

    while (this.running) {
      if (!breaker.canClaim()) {
        await this.pause(settings.pollIntervalMs);
        continue;
      }

      let claim: Claim | null;
      try {
        claim = await this.claim(this.options.db, {
          workerId: this.options.workerId,
          leaseSeconds: settings.leaseSeconds,
        });
        consecutiveDbErrors = 0;
      } catch (err) {
        // The database is unreachable: don't crash, wait longer each time, and keep trying.
        breaker.recordNoCall();
        consecutiveDbErrors += 1;
        const waitMs = Math.min(
          MAX_DB_ERROR_BACKOFF_MS,
          settings.dbErrorBackoffBaseMs * 2 ** (consecutiveDbErrors - 1),
        );
        log.error({ err, slot, retryInMs: waitMs }, 'worker.claim_failed');
        await this.pause(waitMs);
        continue;
      }

      if (!claim) {
        breaker.recordNoCall();
        await this.pause(settings.pollIntervalMs);
        continue;
      }
      await this.process(claim);
    }
  }

  private async process(claim: Claim): Promise<void> {
    const { log, breaker } = this.options;
    const ticketId = claim.ticket.id;
    this.inFlight.set(ticketId, claim);
    if (claim.reclaimed) log.warn({ ticketId }, 'lease.reclaimed');
    else log.info({ ticketId, attempt: claim.ticket.attempts }, 'ticket.claimed');

    try {
      const result = await processTicket(claim, {
        db: this.options.db,
        provider: this.options.provider,
        settings: this.options.settings,
        workerId: this.options.workerId,
        log,
        random: this.options.random,
        now: this.options.now,
        signal: this.cancelCalls.signal,
        embedder: this.options.embedder,
        duplicates: this.options.duplicates,
      });
      this.teachBreaker(result.provider);
    } catch (err) {
      // e.g. the database went away mid-ticket. The ticket stays `processing`; when its lease
      // expires, any worker reclaims it. Nothing is lost.
      breaker.recordNoCall();
      log.error({ err, ticketId }, 'worker.process_failed');
    } finally {
      this.inFlight.delete(ticketId);
    }
  }

  private teachBreaker(signal: ProviderSignal): void {
    const { breaker, log } = this.options;
    const before = breaker.state;
    switch (signal) {
      case 'success':
        breaker.recordSuccess();
        break;
      case 'failure':
        breaker.recordFailure();
        break;
      case 'no_call':
        breaker.recordNoCall();
        break;
    }
    if (breaker.state !== before) {
      log.warn({ from: before, to: breaker.state }, 'worker.breaker_changed');
    }
  }

  /** Waits, but returns early when the worker is stopping. */
  private pause(ms: number): Promise<void> {
    return delay(ms, this.wake.signal);
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
