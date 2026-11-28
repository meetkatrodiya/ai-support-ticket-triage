import type { TicketEvent } from '../../db/schema.ts';
import type { Category, Priority, TicketStatus, TriageSource } from '../../domain/enums.ts';
import type { TicketDetail, TicketListItem, TicketUsage } from '../../repo/ticketReads.ts';

/**
 * The JSON contract of /v1, as named types. Explicit mapping means internal columns (lock token,
 * embedding, content hash, idempotency key) never leak, and a schema change can't silently change
 * the API: it would fail to compile here first.
 */

export interface TriageDto {
  readonly category: Category;
  readonly priority: Priority;
  readonly summary: string;
  readonly suggestedReply: string | null;
  readonly model: string;
  readonly promptVersion: string;
  readonly source: TriageSource;
  readonly createdAt: Date;
}

export interface TicketDetailDto {
  readonly id: string;
  readonly subject: string;
  readonly body: string;
  readonly customerEmail: string;
  readonly status: TicketStatus;
  readonly attempts: number;
  readonly nextAttemptAt: Date;
  readonly lastError: string | null;
  readonly lastClaimedBy: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly triage: TriageDto | null;
  readonly duplicateOf: { readonly ticketId: string; readonly similarity: number | null } | null;
  readonly usage: TicketUsage;
}

export interface TicketListItemDto {
  readonly id: string;
  readonly subject: string;
  readonly customerEmail: string;
  readonly status: TicketStatus;
  readonly createdAt: Date;
  readonly triage: {
    readonly category: Category;
    readonly priority: Priority;
    readonly summary: string;
  } | null;
  readonly duplicateOfTicketId: string | null;
}

export interface TicketEventDto {
  readonly fromStatus: TicketStatus | null;
  readonly toStatus: TicketStatus;
  readonly actor: string;
  readonly reason: string;
  readonly detail: Record<string, unknown> | null;
  readonly requestId: string | null;
  readonly createdAt: Date;
}

export function presentTicketDetail({ ticket, triage, usage }: TicketDetail): TicketDetailDto {
  return {
    id: ticket.id,
    subject: ticket.subject,
    body: ticket.body,
    customerEmail: ticket.customerEmail,
    status: ticket.status,
    attempts: ticket.attempts,
    nextAttemptAt: ticket.nextAttemptAt,
    lastError: ticket.lastError,
    lastClaimedBy: ticket.lastClaimedBy,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    triage: triage
      ? {
          category: triage.category,
          priority: triage.priority,
          summary: triage.summary,
          suggestedReply: triage.suggestedReply,
          model: triage.model,
          promptVersion: triage.promptVersion,
          source: triage.source,
          createdAt: triage.createdAt,
        }
      : null,
    duplicateOf: ticket.duplicateOfTicketId
      ? { ticketId: ticket.duplicateOfTicketId, similarity: ticket.duplicateSimilarity }
      : null,
    usage,
  };
}

export function presentTicketListItem(item: TicketListItem): TicketListItemDto {
  return {
    id: item.id,
    subject: item.subject,
    customerEmail: item.customerEmail,
    status: item.status,
    createdAt: item.createdAt,
    triage:
      item.category && item.priority && item.summary
        ? { category: item.category, priority: item.priority, summary: item.summary }
        : null,
    duplicateOfTicketId: item.duplicateOfTicketId,
  };
}

export function presentEvent(event: TicketEvent): TicketEventDto {
  return {
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    actor: event.actor,
    reason: event.reason,
    detail: event.detail,
    requestId: event.requestId,
    createdAt: event.createdAt,
  };
}
