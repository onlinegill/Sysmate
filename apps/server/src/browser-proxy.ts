import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { HostResolver } from "./network-guard.js";

const HOP_HEADERS = ["proxy-connection", "proxy-authorization", "connection", "keep-alive"];
const refusal = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

/**
 * Chrome's only way out. Each connection checks the host, then connects to the checked IP,
 * so redirects, WebSockets and DNS rebinding cannot reach this machine or its networks.
 */
export class BrowserProxy {
  private server?: Server;
  private readonly sockets = new Set<Socket | Duplex>();

  constructor(private readonly resolveHost: HostResolver) {}

  async start(): Promise<number> {
    if (!this.server) {
      const server = createServer((request, response) => void this.forward(request, response));
      server.on("connect", (request, socket, head) => void this.tunnel(request, socket, head));
      server.on("upgrade", (request, socket, head) => void this.upgrade(request, socket, head));
      server.on("connection", (socket) => this.track(socket));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      this.server = server;
    }
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    if (server) await new Promise((resolve) => server.close(resolve));
  }

  private track<T extends Socket | Duplex>(socket: T): T {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    return socket;
  }

  private pipe(client: Duplex, remote: Socket, head: Buffer, greeting: string): void {
    this.track(remote);
    remote.once("connect", () => {
      if (greeting) client.write(greeting);
      if (head.length) remote.write(head);
      remote.pipe(client);
      client.pipe(remote);
    });
    remote.on("close", () => client.destroy());
    client.on("close", () => remote.destroy());
  }

  private async tunnel(request: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    const match = /^(.+):(\d+)$/.exec(request.url ?? "");
    const address = match ? await this.resolveHost(match[1] as string) : undefined;
    if (!match || !address) {
      client.end(refusal);
      return;
    }
    const remote = connect(Number(match[2]), address);
    this.pipe(client, remote, head, "HTTP/1.1 200 Connection Established\r\n\r\n");
  }

  private async upgrade(request: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    const url = URL.parse(request.url ?? "");
    const address = url ? await this.resolveHost(url.hostname) : undefined;
    if (!url || !address) {
      client.end(refusal);
      return;
    }
    const lines = [`${request.method} ${url.pathname}${url.search} HTTP/1.1`];
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
      const name = request.rawHeaders[index] as string;
      if (!name.toLowerCase().startsWith("proxy-")) lines.push(`${name}: ${request.rawHeaders[index + 1]}`);
    }
    const remote = connect(Number(url.port) || 80, address);
    remote.once("connect", () => remote.write(`${lines.join("\r\n")}\r\n\r\n`));
    this.pipe(client, remote, head, "");
  }

  private async forward(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = URL.parse(request.url ?? "");
    const address = url?.protocol === "http:" ? await this.resolveHost(url.hostname) : undefined;
    if (!url || !address) {
      response.writeHead(403).end();
      return;
    }
    const headers = { ...request.headers };
    for (const name of HOP_HEADERS) delete headers[name];
    const upstream = httpRequest(
      { host: address, port: Number(url.port) || 80, path: url.pathname + url.search, method: request.method, headers },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      },
    );
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  }
}
