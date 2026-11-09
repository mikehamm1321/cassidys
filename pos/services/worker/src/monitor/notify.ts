import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AlertNotification } from '@cassidys/domain';

/** M10-T07: where an alert goes. Every alert is logged; the phone channel is the owner's pick (Q-48). */
export interface Notifier {
  readonly name: string;
  send(alert: AlertNotification): Promise<void>;
}

const LABEL: Record<AlertNotification['kind'], string> = {
  FIRING: 'Problem',
  ESCALATED: 'Getting worse',
  REMINDER: 'Still a problem',
  RESOLVED: 'Fixed',
  TEST: 'Test alert',
};

export function alertTitle(alert: AlertNotification): string {
  return `Cassidy's POS: ${LABEL[alert.kind]}`;
}

/** One JSON line per alert, kept on the hub (logs/alerts.jsonl). */
export class LogNotifier implements Notifier {
  readonly name = 'log';
  constructor(private readonly file: string) {}
  send(alert: AlertNotification): Promise<void> {
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, `${JSON.stringify(alert)}\n`);
    return Promise.resolve();
  }
}

/**
 * A private ntfy topic for the shop (Q-48): anyone who knows the name can read and send to
 * it, so it is long and random, made once at the hub install and kept in the hub's .env.
 */
export function newNtfyTopicUrl(server = 'https://ntfy.sh'): string {
  return `${server}/cassidys-${randomBytes(16).toString('hex')}`;
}

/**
 * A push to the owner's phone through ntfy (the ntfy app; a topic URL such as
 * https://ntfy.sh/<long random topic>, or a self-hosted server). Plain text body, the
 * title and priority as headers. The topic name is the only secret: keep it long and random.
 */
export class NtfyNotifier implements Notifier {
  readonly name = 'ntfy';
  constructor(
    private readonly topicUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  async send(alert: AlertNotification): Promise<void> {
    const priority =
      alert.kind === 'RESOLVED' || alert.kind === 'TEST'
        ? 'default'
        : alert.severity === 'critical'
          ? 'urgent'
          : 'high';
    const res = await this.fetchImpl(this.topicUrl, {
      method: 'POST',
      headers: {
        Title: alertTitle(alert),
        Priority: priority,
        Tags: alert.kind === 'RESOLVED' ? 'white_check_mark' : 'warning',
      },
      body: alert.summary,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`ntfy answered ${String(res.status)}`);
  }
}
