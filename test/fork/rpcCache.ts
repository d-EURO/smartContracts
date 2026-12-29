import { toBeHex } from 'ethers';
import http from 'http';
import { AddressInfo } from 'net';
import { withRetry } from '../../scripts/capTable/common';

const MAX_ATTEMPTS = 10;
const CONCURRENCY = 8;

interface RpcRequest {
  id: unknown;
  method: string;
  params?: unknown[];
}

/**
 * Local JSON-RPC endpoint in front of a remote one, for forks through public endpoints that are slow or leave requests
 * unanswered. It repeats failed requests, stores the answers, and can load many storage slots ahead in parallel. All
 * values are answers of the remote endpoint: a slot loaded ahead by mistake is just never asked for.
 */
export class RpcCache {
  readonly stats = { remote: 0, retries: 0, fromCache: 0 };
  private readonly answers = new Map<string, Promise<unknown>>();
  private readonly server = http.createServer((request, response) => this.serve(request, response));

  constructor(private readonly url: string) {}

  /** Starts the endpoint and returns its URL. */
  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop() {
    this.server.close();
    this.server.closeAllConnections();
  }

  async loadStorage(address: string, slots: string[], block: number) {
    let next = 0;
    const worker = async () => {
      while (next < slots.length) await this.request('eth_getStorageAt', [address, slots[next++], toHex(block)]);
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  }

  private request(method: string, params: unknown[]): Promise<unknown> {
    if (method === 'eth_getStorageAt') {
      params = [String(params[0]).toLowerCase(), toBeHex(BigInt(params[1] as string), 32), ...params.slice(2)];
    }
    const key = JSON.stringify([method, params]);
    const known = this.answers.get(key);
    if (known) {
      this.stats.fromCache++;
      return known;
    }
    const answer = this.forward(method, params);
    this.answers.set(key, answer);
    answer.catch(() => this.answers.delete(key));
    return answer;
  }

  private forward(method: string, params: unknown[]): Promise<unknown> {
    let attempt = 0;
    return withRetry(async () => {
      this.stats.remote++;
      if (attempt++ > 0) this.stats.retries++;
      const response = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`${method}: HTTP status ${response.status}`);
      const { result, error } = (await response.json()) as { result?: unknown; error?: { message: string } };
      if (error || result === undefined) throw new Error(`${method}: ${error?.message ?? 'no result'}`);
      return result;
    }, MAX_ATTEMPTS);
  }

  private async answer({ id, method, params }: RpcRequest) {
    try {
      return { jsonrpc: '2.0', id, result: await this.request(method, params ?? []) };
    } catch (error) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: (error as Error).message } };
    }
  }

  private async serve(request: http.IncomingMessage, response: http.ServerResponse) {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const body = JSON.parse(Buffer.concat(parts).toString()) as RpcRequest | RpcRequest[];
    const answer = Array.isArray(body)
      ? await Promise.all(body.map((entry) => this.answer(entry)))
      : await this.answer(body);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(answer));
  }
}

function toHex(value: number): string {
  return `0x${value.toString(16)}`;
}
