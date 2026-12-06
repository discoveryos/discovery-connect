import { EventEmitter } from "node:events";
import net from "node:net";
import { PeerConnection } from "./connection";

/**
 * Accepts inbound DCTP sessions. Emits:
 *   "connection"   (conn: PeerConnection)
 *   "server-error" (err: Error)
 */
export class DcServer extends EventEmitter {
  private server: net.Server;
  private _port = 0;

  constructor() {
    super();
    this.server = net.createServer({ allowHalfOpen: false }, (socket) => {
      const conn = new PeerConnection(
        socket,
        "in",
        socket.remoteAddress ?? "unknown",
        socket.remotePort ?? 0
      );
      this.emit("connection", conn);
    });
    this.server.on("error", (err) => this.emit("server-error", err));
  }

  listen(port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.server.once("error", onError);
      this.server.listen(port, () => {
        this.server.off("error", onError);
        const addr = this.server.address();
        this._port = typeof addr === "object" && addr ? addr.port : port;
        resolve(this._port);
      });
    });
  }

  get port(): number {
    return this._port;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }
}
