import { DurableObject } from "cloudflare:workers";
import type { RequestMessage, ResponseMessage } from "../../shared/protocol";
import { toHex, fromHex } from "../../shared/hex";
import {
  TUNNEL_PROXY_PROTOCOL,
  X_WEBHOOKS_PROXY_TUNNEL_PREFLIGHT,
} from "../../shared/constants";
import { isValidToken, tokenFromParts } from "../../shared/token";
import { homePage } from "./homePage";
import { Stats } from "./types";
import { tunnelPage } from "./tunnelPage";

const RESPONSE_TIMEOUT_MS = 30_000; // 30 seconds

type PendingResponse = {
  resolve: (value: Response) => void;
  reject: (reason: Error) => void;
  socket: WebSocket;
};

/**
 * Uses the WebSocket Hibernation API: the runtime holds the tunnel client's
 * socket, so an idle tunnel lets the object leave memory and stop billing
 * duration. Anything kept in fields is lost on hibernation; the socket comes
 * back from `ctx.getWebSockets()` and the request count from storage.
 */
export class MyDurableObject extends DurableObject {
  pending = new Map<string, PendingResponse>();
  requests: number = 0;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.requests = (await ctx.storage.get<number>("requests")) ?? 0;
    });
  }

  /**
   * Has to be called `fetch()` otherwise CF errors out with some
   * JSON related error resulting in 500.
   */
  async fetch(request: Request): Promise<Response> {
    console.info("connecting client from", request.url);
    const webSocketPair = new WebSocketPair();
    const [client, server] = Object.values(webSocketPair);

    for (const previous of this.ctx.getWebSockets()) {
      this.rejectPending(previous, new Error("new tunnel client connected"));
      previous.close(4101, "new tunnel client connected");
    }
    this.ctx.acceptWebSocket(server);

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: {
        "Sec-WebSocket-Protocol": TUNNEL_PROXY_PROTOCOL,
      },
    });
  }

  async webSocketMessage(
    _ws: WebSocket,
    data: string | ArrayBuffer,
  ): Promise<void> {
    console.info("got a message from client");

    if (typeof data !== "string") {
      console.error("message is not a string", typeof data);
      return;
    }

    const message: ResponseMessage = JSON.parse(data);
    if (message.type === "response") {
      this.response(message);
    } else {
      console.error("unknown message type", message.type);
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    this.rejectPending(ws, new Error("server closed"));
    console.info("closing connection", code, reason);
    ws.close(1001, `server closed (${code}: ${reason})`);
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error("tunnel client socket error", error);
    this.rejectPending(ws, new Error("tunnel client socket error"));
  }

  connectedClient(): WebSocket | undefined {
    return this.ctx
      .getWebSockets()
      .find((ws) => ws.readyState === WebSocket.OPEN);
  }

  async proxy(request: Request): Promise<Response> {
    console.info("proxying request", request.url);
    const socket = this.connectedClient();
    if (!socket) {
      return new Response("There is no proxy connected to the tunnel.", {
        status: 502,
      });
    }
    // Only an authenticated client's tunnel gets storage; any id can hit /proxy.
    this.requests++;
    this.ctx.storage.put("requests", this.requests);

    const bodyHex = request.body ? toHex(await request.bytes()) : undefined;

    const requestSerializable = {
      method: request.method,
      url: request.url,
      headers: [...request.headers.entries()],
      body: bodyHex,
    };
    const id = crypto.randomUUID();
    const requestMessage: RequestMessage = {
      type: "request",
      id,
      request: requestSerializable,
    };
    const response = new Promise<Response>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, socket });
    });
    socket.send(JSON.stringify(requestMessage));

    try {
      return await withTimeout(response, RESPONSE_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof TimeoutError) {
        return new Response(
          "waiting for response from the tunnel client timed out",
          { status: 504 },
        );
      }
      throw error;
    } finally {
      this.pending.delete(id);
    }
  }

  response(message: ResponseMessage): void {
    const pending = this.pending.get(message.id);
    if (!pending) {
      // Already timed out, or an old client that does not echo the id.
      console.warn("response to an unknown request", message.id);
      return;
    }
    this.pending.delete(message.id);

    const { status, statusText, headers, body: bodyHex } = message.response;

    const body = bodyHex ? fromHex(bodyHex) : undefined;

    pending.resolve(
      new Response(body, {
        status,
        statusText,
        headers: new Headers(headers),
      }),
    );
  }

  rejectPending(socket: WebSocket, reason: Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.socket === socket) {
        pending.reject(reason);
        this.pending.delete(id);
      }
    }
  }

  async stats(): Promise<Stats> {
    return {
      isConnected: !!this.connectedClient(),
      requests: this.requests,
    };
  }
}

class ClientError extends Error {}

function getTunnelId(path: string): string {
  const [, , uuid] = path.split("/");
  if (!uuid) {
    throw new ClientError("Missing tunnel URL");
  }
  if (uuid.length !== 36) {
    throw new ClientError("Invalid tunnel URL");
  }
  return uuid;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      const secret = env.WEBHOOKS_PROXY_TUNNEL_SECRET;
      const secretIsValid = isValidSecret(secret);
      const url = new URL(request.url);
      if (url.pathname.startsWith("/tunnel/")) {
        const tunnelId = getTunnelId(url.pathname);
        const doId = env.MY_DURABLE_OBJECT.idFromName(tunnelId);
        const stub = env.MY_DURABLE_OBJECT.get(doId);
        const stats = await stub.stats();

        return new Response(
          tunnelPage(url.origin, tunnelId, stats, secretIsValid),
          {
            headers: { "content-type": "text/html" },
          },
        );
      } else if (url.pathname.startsWith("/connect/")) {
        const tunnelId = getTunnelId(url.pathname);
        if (secretIsValid) {
          const swspHeader = request.headers.get("Sec-WebSocket-Protocol");
          if (!swspHeader) {
            return new Response(
              "Unauthorized. Please provide the access token in the Sec-WebSocket-Protocol header.",
              { status: 401 },
            );
          }
          const [protocol, token] = swspHeader.split(/,\s*/);
          if (protocol !== TUNNEL_PROXY_PROTOCOL) {
            return new Response("Invalid protocol. Expected 'tunnel-proxy'.", {
              status: 400,
            });
          }

          if (!(await isValidToken(secret, tunnelId, token))) {
            return new Response("Unauthorized. Invalid token.", {
              status: 401,
            });
          }
        }

        if (request.headers.get(X_WEBHOOKS_PROXY_TUNNEL_PREFLIGHT) === "yes") {
          // This is a preflight request to check if the tunnel is reachable.
          // We can return a simple 200 OK response to indicate that the tunnel is ready.
          return new Response("Tunnel is ready");
        }

        // Expect to receive a WebSocket Upgrade request.
        // If there is one, accept the request and return a WebSocket Response.

        const upgradeHeader = request.headers.get("Upgrade");
        if (!upgradeHeader || upgradeHeader !== "websocket") {
          return new Response("Expected `Upgrade: websocket`", {
            status: 426,
          });
        }
        const doId = env.MY_DURABLE_OBJECT.idFromName(tunnelId);
        const stub = env.MY_DURABLE_OBJECT.get(doId);
        return stub.fetch(request);
      } else if (url.pathname.startsWith("/proxy/")) {
        const tunnelId = getTunnelId(url.pathname);
        const doId = env.MY_DURABLE_OBJECT.idFromName(tunnelId);
        const stub = env.MY_DURABLE_OBJECT.get(doId);
        return stub.proxy(request);
      } else if (url.pathname == "/") {
        return new Response(
          homePage({
            isSecretSet: secretIsValid,
          }),
          {
            headers: { "content-type": "text/html" },
          },
        );
      }
      return new Response("Not found", { status: 404 });
    } catch (error) {
      if (error instanceof ClientError) {
        return new Response(error.message, { status: 400 });
      }
      throw error;
    }
  },
} satisfies ExportedHandler<Env>;

class TimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      reject(new TimeoutError(`a promise timed out after ${ms}ms`));
    }, ms);

    promise.then(resolve, reject).finally(() => {
      clearTimeout(timeoutId);
    });
  });
}

function isValidSecret(secret: unknown): secret is string {
  // A valid secret is a string of 40 characters (30 bytes in Base64).
  return typeof secret === "string" && secret.length === 40;
}
