import {
  DispatchPlanResponseSchema,
  DispatchPlanSavedSchema,
  type DispatchPlanCommand,
} from '@cassidys/contracts';
import { request } from './request';

/** One press on the Assigned runs panel: a retry of the same press sends the same key. */
export interface SavedPlanCommand {
  key: string;
  command: DispatchPlanCommand;
}

/** Automatic delivery assignment (AUTO_DISPATCH.md): the planned runs, the line, the waiting. */
export async function getDispatchPlan(signal?: AbortSignal) {
  return DispatchPlanResponseSchema.parse(
    await request('GET', '/v1/dispatch/plan', signal ? { signal } : {}),
  );
}

export async function sendPlanCommand(saved: SavedPlanCommand) {
  return DispatchPlanSavedSchema.parse(
    await request('POST', '/v1/dispatch/plan-commands', {
      body: saved.command,
      headers: { 'idempotency-key': saved.key },
    }),
  );
}
