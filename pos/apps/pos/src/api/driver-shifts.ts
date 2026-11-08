import {
  DriverRosterSchema,
  DriverShiftSavedSchema,
  DriverShiftSchema,
  type DriverShiftCommand,
} from '@cassidys/contracts';
import { request } from './request';
export interface SavedDriverCommand {
  key: string;
  command: DriverShiftCommand;
}
export async function getDriverRoster() {
  return DriverRosterSchema.parse(await request('GET', '/v1/drivers/roster'));
}
export async function getDriverShift(id: string) {
  return DriverShiftSchema.parse(
    await request('GET', `/v1/driver-shifts/${encodeURIComponent(id)}`),
  );
}
export async function sendDriverCommand(saved: SavedDriverCommand) {
  return DriverShiftSavedSchema.parse(
    await request('POST', '/v1/driver-shifts/commands', {
      body: saved.command,
      headers: { 'idempotency-key': saved.key },
    }),
  );
}
