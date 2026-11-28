import { Router, type RequestHandler } from 'express';
import { db } from '../../db/client.ts';
import { listEvents } from '../../repo/ticketEvents.ts';
import { getTicketDetail, listTickets, ticketExists } from '../../repo/ticketReads.ts';
import { createTicket, requeueTicket } from '../../repo/tickets.ts';
import { ConflictError, NotFoundError } from '../errors.ts';
import { requireJson } from '../middleware/requireJson.ts';
import { input, validate } from '../middleware/validate.ts';
import { encodeCursor } from '../../domain/cursor.ts';
import { presentEvent, presentTicketDetail, presentTicketListItem } from './presenters.ts';
import * as schemas from './schemas.ts';

export interface TicketRoutesOptions {
  /** Required on every read and support endpoint. */
  readonly auth: RequestHandler;
  /** Guards submission; a no-op unless REQUIRE_API_KEY_FOR_SUBMIT is set. */
  readonly submitGuards: readonly RequestHandler[];
}

function requestIdOf(id: unknown): string | undefined {
  return typeof id === 'string' ? id : undefined;
}

export function ticketRoutes({ auth, submitGuards }: TicketRoutesOptions): Router {
  const router = Router();

  router.post(
    '/tickets',
    ...submitGuards,
    requireJson,
    validate(schemas.submitTicket),
    async (req, res) => {
      const { body, headers } = input(req, schemas.submitTicket);
      const result = await createTicket(
        { ...body, idempotencyKey: headers['idempotency-key'] },
        { requestId: requestIdOf(req.id) },
      );
      if (result.kind === 'idempotency_conflict') {
        throw new ConflictError(
          'Idempotency-Key was already used for a different ticket',
          'IDEMPOTENCY_KEY_REUSED',
        );
      }
      req.log.info({ ticketId: result.ticket.id, outcome: result.kind }, 'ticket.created');
      res
        .status(202)
        .location(`/v1/tickets/${result.ticket.id}`)
        .json({ id: result.ticket.id, status: result.ticket.status });
    },
  );

  router.get('/tickets', auth, validate(schemas.listTickets), async (req, res) => {
    const { query } = input(req, schemas.listTickets);
    const page = await listTickets(query);
    res.json({
      data: page.items.map(presentTicketListItem),
      nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null,
    });
  });

  router.get('/tickets/:id', auth, validate(schemas.ticketById), async (req, res) => {
    const { params } = input(req, schemas.ticketById);
    const detail = await getTicketDetail(params.id);
    if (!detail) throw new NotFoundError('Ticket not found');
    res.json(presentTicketDetail(detail));
  });

  router.get('/tickets/:id/events', auth, validate(schemas.ticketById), async (req, res) => {
    const { params } = input(req, schemas.ticketById);
    if (!(await ticketExists(params.id))) throw new NotFoundError('Ticket not found');
    const events = await listEvents(db, params.id);
    res.json({ data: events.map(presentEvent) });
  });

  router.post('/tickets/:id/requeue', auth, validate(schemas.ticketById), async (req, res) => {
    const { params } = input(req, schemas.ticketById);
    const result = await requeueTicket(params.id, { requestId: requestIdOf(req.id) });
    switch (result.kind) {
      case 'not_found':
        throw new NotFoundError('Ticket not found');
      case 'wrong_state':
        throw new ConflictError(
          `Ticket is ${result.status}; only needs_review or failed tickets can be requeued`,
        );
      case 'requeued':
        req.log.info({ ticketId: result.ticket.id }, 'ticket.requeued');
        res.status(202).json({ id: result.ticket.id, status: result.ticket.status });
    }
  });

  return router;
}
