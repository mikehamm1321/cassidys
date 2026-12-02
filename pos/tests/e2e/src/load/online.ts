/**
 * A stand-in for the cloud ordering service (ADR-0015) on a loopback port: the hub's real
 * HTTP client polls it for website orders and reports each answer back. It keeps its own
 * state, so a hub crash does not lose an order the "website" took. While the synthetic
 * internet is cut it drops every connection, the way an unreachable service fails.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';

export interface WebOrder {
  id: string;
  receivedAt: string;
  status: 'RECEIVED' | 'CLAIMED';
  menuVersionId: string;
  quotedTotalCents: number;
  request: {
    cart: {
      lines: { itemId: string; variantId: string; quantity: number; modifiers: unknown[] }[];
      couponCodes: string[];
      declinedComplimentary: string[];
    };
    fulfillment: { type: 'PICKUP' };
    customer: { name: string; phone: string };
    payment: 'AT_PICKUP';
    expectedTotalCents: number;
  };
}
export interface WebResult {
  outcome: string;
  hubOrderId?: string;
  displayNumber?: number;
  totalCents?: number;
}

const body = async (req: IncomingMessage): Promise<unknown> => {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  return text === '' ? undefined : JSON.parse(text);
};

export class FakeOrderingService {
  private server: Server | undefined;
  private waiting: WebOrder[] = [];
  /** Every answer the hub sent, in order (a second answer for one order is a fault). */
  readonly results: { id: string; result: WebResult }[] = [];
  menuPushes = 0;
  up = true;
  dropped = 0;
  port = 0;

  constructor(private readonly key: string) {}

  add(order: WebOrder): void {
    this.waiting.push(order);
  }
  pending(): number {
    return this.waiting.length;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      if (!this.up) {
        this.dropped += 1;
        req.socket.destroy();
        return;
      }
      void (async () => {
        if (req.headers.authorization !== `Bearer ${this.key}`) {
          res.writeHead(401).end();
          return;
        }
        const path = req.url ?? '';
        const payload = await body(req);
        const json = (status: number, value: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
        };
        const lastMenu = this.lastMenu;
        if (req.method === 'POST' && path === '/v1/hub/heartbeat') {
          json(200, { menuVersionId: lastMenu });
          return;
        }
        if (req.method === 'PUT' && path === '/v1/hub/menu') {
          this.menuPushes += 1;
          this.lastMenu = (payload as { versionId?: string }).versionId ?? null;
          json(200, {});
          return;
        }
        if (req.method === 'GET' && path === '/v1/hub/orders') {
          json(200, { orders: this.waiting });
          return;
        }
        const claim = /^\/v1\/hub\/orders\/([^/]+)\/claim$/.exec(path);
        if (req.method === 'POST' && claim) {
          const order = this.waiting.find((w) => w.id === claim[1]);
          if (!order) {
            json(404, {});
            return;
          }
          order.status = 'CLAIMED';
          json(200, {});
          return;
        }
        const result = /^\/v1\/hub\/orders\/([^/]+)\/result$/.exec(path);
        if (req.method === 'POST' && result) {
          const id = result[1] ?? '';
          const order = this.waiting.find((w) => w.id === id);
          this.results.push({ id, result: payload as WebResult });
          if (!order) {
            json(409, {});
            return;
          }
          this.waiting = this.waiting.filter((w) => w.id !== id);
          json(200, {});
          return;
        }
        json(404, {});
      })().catch(() => {
        res.writeHead(500).end();
      });
    });
    const server = this.server;
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    this.port = address.port;
  }
  private lastMenu: string | null = null;

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((done) =>
      server.close(() => {
        done();
      }),
    );
  }
}
