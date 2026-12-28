import request, { type Response } from 'supertest';
import { type App } from 'supertest/types';

type Method = 'get' | 'post' | 'patch' | 'delete';

/**
 * A browser-like client: keeps cookies (supertest agent) and echoes the CSRF
 * cookie in the X-CSRF-Token header, exactly as the web app does.
 */
export class ApiClient {
  private readonly agent;
  private csrf: string | undefined;
  private readonly cookies = new Map<string, string>();

  constructor(private readonly server: App) {
    this.agent = request.agent(server);
  }

  async init(): Promise<this> {
    const res = await this.agent.get('/api/v1/auth/csrf').expect(200);
    this.captureCookies(res);
    return this;
  }

  get(path: string): Promise<Response> {
    return this.send('get', path);
  }

  post(path: string, body?: object): Promise<Response> {
    return this.send('post', path, body);
  }

  /** A POST left un-awaited, so a test can abort it mid-stream (the browser's Stop button). */
  startPost(path: string, body: object) {
    let req = this.agent.post(`/api/v1${path}`);
    if (this.csrf !== undefined) req = req.set('x-csrf-token', this.csrf);
    return req.send(body);
  }

  patch(path: string, body?: object): Promise<Response> {
    return this.send('patch', path, body);
  }

  delete(path: string): Promise<Response> {
    return this.send('delete', path);
  }

  /** Request without the CSRF header (to test the guard). */
  postWithoutCsrf(path: string, body?: object): Promise<Response> {
    return this.agent.post(`/api/v1${path}`).send(body ?? {});
  }

  /** Last value the server set for a cookie (e.g. to replay a "stolen" token). */
  cookie(name: string): string | undefined {
    return this.cookies.get(name);
  }

  /**
   * POST with an explicit Cookie header instead of the jar (an attacker
   * replaying a token). Adds a valid CSRF pair so only the token is tested.
   */
  async rawPost(path: string, cookieHeader: string): Promise<Response> {
    const csrf = this.csrf ?? '';
    return request(this.server)
      .post(`/api/v1${path}`)
      .set('Cookie', `${cookieHeader}; cog_csrf=${csrf}`)
      .set('x-csrf-token', csrf);
  }

  private async send(method: Method, path: string, body?: object): Promise<Response> {
    let req = this.agent[method](`/api/v1${path}`);
    if (this.csrf !== undefined) req = req.set('x-csrf-token', this.csrf);
    const res = body === undefined ? await req : await req.send(body);
    this.captureCookies(res);
    return res;
  }

  /** The API rotates the CSRF cookie on login/refresh; follow it like a browser would. */
  private captureCookies(res: Response): void {
    const setCookie = res.headers['set-cookie'] as unknown as string[] | undefined;
    for (const cookie of setCookie ?? []) {
      const match = /^([^=]+)=([^;]*)/.exec(cookie);
      if (!match?.[1]) continue;
      const value = decodeURIComponent(match[2] ?? '');
      this.cookies.set(match[1], value);
      if (match[1] === 'cog_csrf') this.csrf = value;
    }
  }
}

let counter = 0;

/** Unique, valid signup data. */
export function newUser(prefix = 'user'): { email: string; password: string; fullName: string } {
  counter += 1;
  const id = `${prefix}${String(counter)}-${String(Date.now())}`;
  return {
    email: `${id}@example.test`,
    password: 'correct horse battery staple',
    fullName: `Test ${id}`,
  };
}

export interface SessionBody {
  user: { id: string; email: string };
  activeOrganization: { id: string; role: string } | null;
  organizations: { id: string; role: string }[];
}

/** Signs up a user with their own organization and returns a logged-in client. */
export async function signedUpClient(
  server: App,
  prefix = 'user',
  organizationName: string | undefined = `${prefix} org`,
): Promise<{ client: ApiClient; session: SessionBody; credentials: ReturnType<typeof newUser> }> {
  const client = await new ApiClient(server).init();
  const credentials = newUser(prefix);
  const res = await client.post('/auth/signup', { ...credentials, organizationName });
  if (res.status !== 201)
    throw new Error(`signup failed: ${String(res.status)} ${JSON.stringify(res.body)}`);
  return { client, session: res.body as SessionBody, credentials };
}
