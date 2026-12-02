import {
  DispatchBoardSchema,
  DispatchSavedSchema,
  type DispatchCommand,
} from '@cassidys/contracts';
import { request } from './request';
export interface SavedDispatchCommand {
  key: string;
  command: DispatchCommand;
}
export async function getDispatchBoard() {
  return DispatchBoardSchema.parse(await request('GET', '/v1/dispatch/board'));
}
export async function sendDispatchCommand(saved: SavedDispatchCommand) {
  return DispatchSavedSchema.parse(
    await request('POST', '/v1/dispatch/commands', {
      body: saved.command,
      headers: { 'idempotency-key': saved.key },
    }),
  );
}
