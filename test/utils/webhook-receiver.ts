import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';

export interface ReceivedWebhook {
  /** The public address the application wanted to reach. */
  target: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A server on this machine that takes every https.request the application makes. */
export class WebhookReceiver {
  readonly received: ReceivedWebhook[] = [];
  private readonly server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      this.received.push({
        target: String(req.headers['x-test-target']),
        path: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200).end('OK');
    });
  });
  private spy?: jest.SpyInstance;

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    this.spy = jest.spyOn(https, 'request').mockImplementation(((
      options: https.RequestOptions,
      onResponse: (res: http.IncomingMessage) => void,
    ) =>
      http.request(
        {
          method: options.method,
          path: options.path,
          headers: { ...options.headers, 'x-test-target': `${options.hostname}:${options.port}` },
          hostname: '127.0.0.1',
          port,
          agent: false,
        },
        onResponse,
      )) as typeof https.request);
  }

  async stop(): Promise<void> {
    this.spy?.mockRestore();
    await new Promise((resolve) => this.server.close(resolve));
  }
}
