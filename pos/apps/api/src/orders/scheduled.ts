import { ScheduledFireCommandSchema } from '@cassidys/contracts';
import { z } from 'zod';
import type { OutboxHandler } from '@cassidys/database';
import type { Clock } from '@cassidys/domain';
import type { OrderService } from './service';

/** Internal durable commands; never broadcast to terminals as realtime payloads. */
export function scheduledFireHandler(
  service: () => OrderService | undefined,
  clock: Clock,
  locationId: () => string,
): OutboxHandler {
  return async (event) => {
    if (event.locationId !== locationId()) throw new Error('Unexpected scheduled command scope');
    const orders = service();
    if (!orders) throw new Error('Orders unavailable for scheduled fire');
    if (event.eventType === 'order.advance_due') {
      const { orderId } = z.object({ orderId: z.uuid() }).strict().parse(event.payload);
      await orders.releaseAdvanceNotice(orderId);
      return;
    }
    if (event.eventType === 'order.paper_due') {
      const { orderId } = z.object({ orderId: z.uuid() }).strict().parse(event.payload);
      await orders.releaseScheduledPaper(orderId);
      return;
    }
    if (event.eventType !== 'order.fire_due') throw new Error('Unexpected scheduled command type');
    const command = ScheduledFireCommandSchema.parse(event.payload);
    if (Date.parse(command.fireAt) > clock.now().getTime())
      throw new Error('Scheduled fire is not due');
    await orders.fireScheduled(command, event.id);
  };
}
