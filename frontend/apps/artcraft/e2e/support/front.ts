// AUTHORED-BY Claude Opus 5.6
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_HOST, CLIENT_ID, IDENTITY_HOST, NOT_A_PROVIDER, REDIRECT_URI, ACP_HOST, WAC_HOST } from "./hosts.mjs";
import { type HostedArtCraft, isHostedHost } from "./hosted.js";

const DIST = fileURLToPath(new URL("../../dist/", import.meta.url));
const TYPES: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".mjs": "text/javascript",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};

const clientDocument = {
  "@context": ["https://www.w3.org/ns/solid/oidc-context.jsonld"],
  client_id: CLIENT_ID,
  client_name: "ArtCraft",
  application_type: "native",
  redirect_uris: [REDIRECT_URI],
  scope: "openid webid offline_access",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

/** One request the app made to a Solid server. */
export interface PodRequest {
  /** When it arrived, and when its answer had been sent. */
  from: number;
  to: number;
  method: string;
  path: string;
  /** 0 until it is answered. */
  status: number;
  /** Whether it carried the artist's credentials. */
  signed: boolean;
}

/** Time every answer of a Solid server takes on its way, as if it were far away (`E2E_POD_DELAY_MS`). */
const POD_DELAY_MS = Number(process.env.E2E_POD_DELAY_MS ?? 0);

/**
 * The whole internet, as far as the browser can tell: one TLS server that answers for the app's own
 * page, ArtCraft's hosted services, its identity document and the Solid servers behind it.
 */
export class Front {
  /** The hosted account of the running test. */
  hosted: HostedArtCraft | null = null;
  /** The Content-Security-Policy the shell gives the window it built last. */
  policy = "";
  /** Local ports of the running Solid servers, by public host. A host without one refuses connections. */
  readonly pods = new Map<string, number>();
  /** What the app's page asked of the Solid servers, in order. */
  readonly podRequests: PodRequest[] = [];
  private constructor(
    private readonly server: https.Server,
    readonly certificate: string,
  ) {}

  static async start(directory: string): Promise<Front> {
    if (!existsSync(path.join(DIST, "index.html"))) throw new Error("There is no build of the app: run `npm run build:app` in e2e/ first.");
    const key = path.join(directory, "key.pem");
    const certificate = path.join(directory, "cert.pem");
    const names = [APP_HOST, IDENTITY_HOST, WAC_HOST, ACP_HOST, NOT_A_PROVIDER].map((name) => `DNS:${name}`).join(",");
    // A throwaway certificate per run: trusted by the Solid server only, never by the computer.
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=ArtCraft journeys", "-addext", `subjectAltName=${names}`, "-keyout", key, "-out", certificate],
      { stdio: "pipe" },
    );
    const server = https.createServer({ key: readFileSync(key), cert: readFileSync(certificate) });
    const front = new Front(server, certificate);
    server.on("request", (request, response) => front.answer(request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return front;
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private answer(request: http.IncomingMessage, response: http.ServerResponse): void {
    const host = (request.headers.host ?? "").replace(/:\d+$/, "");
    if (host === APP_HOST) return this.page(request, response);
    if (host === WAC_HOST || host === ACP_HOST) return this.pod(host, request, response);
    if (isHostedHost(host)) return this.hostedService(host, request, response);
    if (host === IDENTITY_HOST) {
      response.writeHead(200, { "content-type": "application/ld+json", "access-control-allow-origin": "*" }).end(JSON.stringify(clientDocument));
      return;
    }
    // Fonts, analytics, model lists, a blog: reachable, and nothing the app is after.
    response.writeHead(404, { "content-type": "text/plain", "access-control-allow-origin": "*" }).end();
  }

  private page(request: http.IncomingMessage, response: http.ServerResponse): void {
    const { pathname } = new URL(request.url ?? "/", `https://${APP_HOST}`);
    const file = path.join(DIST, decodeURIComponent(pathname === "/" ? "/index.html" : pathname));
    if (!file.startsWith(DIST) || !existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
      "content-security-policy": this.policy,
      "cache-control": pathname === "/" ? "no-store" : "max-age=3600",
    });
    response.end(readFileSync(file));
  }

  private hostedService(host: string, request: http.IncomingMessage, response: http.ServerResponse): void {
    const cors = {
      "access-control-allow-origin": request.headers.origin ?? "*",
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": request.headers["access-control-request-headers"] ?? "*",
      "access-control-allow-methods": "GET, POST, DELETE",
    };
    if (request.method === "OPTIONS") {
      response.writeHead(204, cors).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const answer = this.hosted?.handle({
        method: request.method ?? "GET",
        url: new URL(request.url ?? "/", `https://${host}`),
        contentType: request.headers["content-type"] ?? "",
        body: Buffer.concat(chunks),
      });
      if (!answer) response.writeHead(503, cors).end();
      else response.writeHead(answer.status, { ...cors, "content-type": answer.contentType }).end(answer.body);
    });
  }

  private pod(host: string, request: http.IncomingMessage, response: http.ServerResponse): void {
    const port = this.pods.get(host);
    // A server that is down closes the connection: it gives the browser no answer to misread.
    const refuse = () => void request.socket.destroy();
    if (!port) return refuse();
    if (request.headers.origin === `https://${APP_HOST}`) this.record(request, response);
    if (POD_DELAY_MS > 0) setTimeout(() => this.forward(port, host, request, response, refuse), POD_DELAY_MS);
    else this.forward(port, host, request, response, refuse);
  }

  private record(request: http.IncomingMessage, response: http.ServerResponse): void {
    const entry: PodRequest = { from: Date.now(), to: 0, method: request.method ?? "", path: request.url ?? "", status: 0, signed: request.headers.authorization !== undefined };
    this.podRequests.push(entry);
    response.once("finish", () => Object.assign(entry, { to: Date.now(), status: response.statusCode }));
  }

  private forward(port: number, host: string, request: http.IncomingMessage, response: http.ServerResponse, refuse: () => void): void {
    const upstream = http.request(
      { host: "127.0.0.1", port, method: request.method, path: request.url, headers: { ...request.headers, "x-forwarded-proto": "https", "x-forwarded-host": host } },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on("error", refuse);
    request.pipe(upstream);
  }
}
