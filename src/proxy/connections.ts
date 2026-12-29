import type { Server } from "node:http";
import { Server as NetServer, type Socket } from "node:net";

/**
 * The connections of the server, to close them without cutting an answer off.
 * `server.close()` of Node ends a connection once its answer was handed over,
 * although a slow client may still be reading it.
 */
export class Connections {
  private readonly open = new Set<Socket>();
  private readonly busy = new Set<Socket>();

  constructor(private readonly server: Server) {
    server.on("connection", (socket) => {
      this.open.add(socket);
      socket.once("close", () => this.open.delete(socket));
    });
    server.on("request", ({ socket }, response) => {
      this.busy.add(socket);
      response.once("close", () => this.busy.delete(socket)); // the last byte has left
    });
  }

  /** Take no new connections, and end each one after its last answer. */
  async close(): Promise<void> {
    NetServer.prototype.close.call(this.server);
    while (this.open.size > 0) {
      for (const socket of this.open) if (!this.busy.has(socket)) socket.destroySoon();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}
