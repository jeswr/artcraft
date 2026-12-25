// AUTHORED-BY Claude Opus 5.6
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Front } from "./front.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const SERVER_HOME = process.env.E2E_CSS_DIR ?? path.join(here, "..");

export interface PodAccount {
  email: string;
  password: string;
  name: string;
  /** What the artist types. */
  address: string;
  /** The pod's root. */
  root: string;
}

/** A Community Solid Server of the suite's own, with nothing in it but what a test makes. */
export class PodServer {
  private process: ChildProcess | null = null;
  private log = "";
  private accounts = 0;

  constructor(
    private readonly front: Front,
    readonly host: string,
    /** One of the server's own published configurations. */
    private readonly config: "file.json" | "file-acp.json",
    private readonly data: string,
  ) {}

  get origin(): string {
    return `https://${this.host}`;
  }

  async start(): Promise<void> {
    if (this.process) return;
    const port = await freePort();
    const env: NodeJS.ProcessEnv = { ...process.env, E2E_FRONT_PORT: String(this.front.port), NODE_EXTRA_CA_CERTS: this.front.certificate };
    for (const name of Object.keys(env)) if (/_proxy$/i.test(name) || name === "NODE_OPTIONS") delete env[name];
    const bin = path.join(SERVER_HOME, "node_modules/@solid/community-server/bin/server.js");
    if (!existsSync(bin)) throw new Error(`There is no Solid server at ${bin}: run \`npm ci --ignore-scripts\` in e2e/ first.`);
    const child = spawn(
      process.execPath,
      ["--require", path.join(here, "host-map.cjs"), bin, "-c", `@css:config/${this.config}`, "-f", this.data, "-p", String(port), "-b", `${this.origin}/`, "-l", "warn"],
      { env, cwd: SERVER_HOME, stdio: ["ignore", "pipe", "pipe"] },
    );
    this.process = child;
    const keep = (chunk: Buffer) => (this.log = (this.log + chunk.toString()).slice(-20_000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    await this.untilAnswering(port, child);
    this.front.pods.set(this.host, port);
  }

  /** The server goes away, as in a power cut. Its files stay. */
  async stop(): Promise<void> {
    this.front.pods.delete(this.host);
    const child = this.process;
    this.process = null;
    if (!child || child.exitCode !== null) return;
    const gone = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await gone;
  }

  /** Forgets every sign-in it gave out, as a provider does when a session is revoked or runs out. */
  async forgetSignIns(): Promise<void> {
    await this.stop();
    const adapters = path.join(this.data, ".internal/idp/adapter");
    for (const kind of ["RefreshToken", "Grant", "Session", "AccessToken"]) rmSync(path.join(adapters, kind), { recursive: true, force: true });
    await this.start();
  }

  /** A new account with one pod, exactly as the server makes them. */
  async createAccount(): Promise<PodAccount> {
    const name = `marie-${++this.accounts}`;
    const account = { email: `${name}@example.org`, password: `only-for-${name}`, name, address: this.host, root: `${this.origin}/${name}/` };
    const call = async (url: string, body: unknown, token?: string) => {
      const response = await this.fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `CSS-Account-Token ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
      return (await response.json()) as unknown;
    };
    const { authorization } = (await call(`${this.origin}/.account/account/`, {})) as { authorization: string };
    const { controls } = (await call(`${this.origin}/.account/`, undefined, authorization)) as { controls: { password: { create: string }; account: { pod: string } } };
    await call(controls.password.create, { email: account.email, password: account.password }, authorization);
    await call(controls.account.pod, { name }, authorization);
    return account;
  }

  /** A request from someone who is not signed in to anything. */
  fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const port = this.front.pods.get(this.host);
    const { pathname, search } = new URL(url);
    return fetch(`http://127.0.0.1:${port}${pathname}${search}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), "x-forwarded-proto": "https", "x-forwarded-host": this.host },
    });
  }

  /** The address of everything in a pod, containers included, from the server's own disk. */
  contents(account: PodAccount): string[] {
    const walk = (directory: string, url: string): string[] =>
      readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        // The server keeps a type it cannot tell from the name after a `$`.
        const name = entry.name.replace(/\$\.[A-Za-z0-9]+$/, "");
        const at = `${url}${name.includes("%") ? name : encodeURIComponent(name)}`;
        return entry.isDirectory() ? [`${at}/`, ...walk(path.join(directory, entry.name), `${at}/`)] : [at];
      });
    return walk(path.join(this.data, account.name), account.root);
  }

  /** The owner, on the provider's own page, lets everyone read a folder; what comes back closes it again. WAC only. */
  openToEveryone(account: PodAccount, folder: string): () => void {
    const file = path.join(this.data, account.name, folder, ".acl");
    const before = existsSync(file) ? readFileSync(file) : null;
    const rule = (who: string, modes: string) => `[] a acl:Authorization; ${who}; acl:accessTo <./>; acl:default <./>; acl:mode ${modes}.\n`;
    writeFileSync(file, `@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n@prefix foaf: <http://xmlns.com/foaf/0.1/>.\n${rule(`acl:agent <${account.root}profile/card#me>`, "acl:Read, acl:Write, acl:Control")}${rule("acl:agentClass foaf:Agent", "acl:Read")}`);
    return () => (before ? writeFileSync(file, before) : rmSync(file));
  }

  /** Whoever runs the server lets every account with it read everything below its root, pods included; what comes back undoes it. ACP only. */
  openAboveToSignedIn(): () => void {
    const file = path.join(this.data, ".acr");
    const before = existsSync(file) ? readFileSync(file) : null;
    writeFileSync(file, `@prefix acl: <http://www.w3.org/ns/auth/acl#>.
@prefix acp: <http://www.w3.org/ns/solid/acp#>.
[] a acp:AccessControlResource; acp:resource <./>; acp:memberAccessControl [ a acp:AccessControl; acp:apply [
  a acp:Policy; acp:allow acl:Read; acp:anyOf [ a acp:Matcher; acp:agent acp:AuthenticatedAgent ] ] ].
`);
    return () => (before ? writeFileSync(file, before) : rmSync(file));
  }

  /** Whether any file of the pod has this text in it. */
  mentions(account: PodAccount, text: string): boolean {
    const root = path.join(this.data, account.name);
    return readdirSync(root, { recursive: true, withFileTypes: true }).some((entry) => entry.isFile() && readFileSync(path.join(entry.parentPath, entry.name)).includes(text));
  }

  private async untilAnswering(port: number, child: ChildProcess): Promise<void> {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        await fetch(`http://127.0.0.1:${port}/`, { headers: { "x-forwarded-proto": "https", "x-forwarded-host": this.host } });
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw new Error(`The Solid server did not start.\n${this.log}`);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}
