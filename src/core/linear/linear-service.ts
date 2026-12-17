// The app's own read-only line to Linear (ME-101): Linear's hosted MCP server,
// signed in once in the browser (OAuth with PKCE, the client registered on the
// fly). No API key, and no Claude tokens: it keeps working when the Claude
// limit runs out. Issues are kept in memory only, for a minute at a time.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { auth, UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { issueKey } from '../../shared/models';
import {
  ISSUE_ID,
  isOpen,
  type IssueSearch,
  type LinearIssue,
  type LinearSignIn,
  type LinearSource,
  type LinearSourceOption,
  type LinearStatusType,
  type PrLink,
  type RoomIssues,
} from '../../shared/linear';

export const LINEAR_MCP_URL = 'https://mcp.linear.app/mcp';
/** Read only: the app never changes anything in Linear (the majordomo does, with its own tools). */
const SCOPE = 'read';
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const ISSUES_FRESH_MS = 60_000;
/** How long before asking again about a room's source whose client isn't known. */
const CLIENTS_RETRY_MS = 10 * 60_000;
/** How long a priority lookup waits on Linear before giving up (priority: last known, else null). */
const PRIORITY_TIMEOUT_MS = 5_000;
/** How long fetching an issue for an agent's task waits on Linear before the task goes without it. */
const BRIEF_TIMEOUT_MS = 10_000;
/** Characters of an issue an agent's task carries, at most: the rest is a link away. */
export const ISSUE_BRIEF_CAP = 8_000;
/** Comments an agent's task carries, at most, oldest first. */
const BRIEF_COMMENTS = 50;
/** Pages of issues per project, at most: plenty for a quarter's work. */
const MAX_PAGES = 8;
/** Issues a lookup by words lists, at most. */
const SEARCH_LIMIT = 25;
/** Issues found by the person's lookups kept, so main takes a picked one's title and link from Linear, not the window. */
const FOUND_MAX = 200;
const ISSUE_FIELDS = [
  'id',
  'title',
  'url',
  'gitBranchName',
  'project',
  'status',
  'statusType',
  'priority',
  'dueDate',
];

/** Where the sign-in is kept between runs (encrypted by the OS, in the app). */
export interface SecretStore {
  read(): string | null;
  write(value: string | null): void;
}

interface Saved {
  client?: OAuthClientInformationMixed;
  /** The redirect the client was registered with: a new one registers again. */
  redirectUrl?: string;
  tokens?: OAuthTokens;
}

export interface LinearDeps {
  secrets: SecretStore;
  /** Opens the sign-in page in the person's browser. */
  openBrowser(url: string): Promise<void>;
  /** The sign-in state changed. */
  changed(state: LinearSignIn): void;
  /** Linear's MCP server. Default: LINEAR_MCP_URL; a dev build may point at a fake one. */
  serverUrl?: string;
  /** Linear told these issues' projects (null: in none), at `at`. */
  projects?(list: Array<{ id: string; project: string | null }>, at: number): void;
}

type ToolArgs = Record<string, unknown>;

export class LinearService {
  private saved: Saved;
  private state: LinearSignIn;
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private signingIn: Promise<void> | null = null;
  /** Ends the sign-in under way, if any, so signing out isn't undone by it. */
  private abortSignIn: ((err: Error) => void) | null = null;
  /**
   * Calls go one at a time. When the access token expires, each call in flight
   * would refresh it on its own with the same refresh token; Linear may rotate
   * it, so the second refresh would fail and sign the person out.
   */
  private queue: Promise<unknown> = Promise.resolve();
  private issues = new Map<string, { at: number; issues: LinearIssue[] }>();
  /** Issues' priorities as Linear last told them (a room's issues, or get_issue), and when. */
  private priorities = new Map<string, { at: number; priority: number }>();
  private sources: LinearSourceOption[] | null = null;
  /** Each source's client, as Linear last told it: each client is an initiative. Null: it's under none, or several. */
  private clients = new Map<string, string | null>();
  /** When knownClient last had to ask. */
  private clientsAskedAt = 0;
  /** Issues the person's lookups found, latest last (searchIssues). */
  private found = new Map<string, LinearIssue>();

  private readonly serverUrl: string;

  constructor(private readonly deps: LinearDeps) {
    this.serverUrl = deps.serverUrl ?? LINEAR_MCP_URL;
    this.saved = parseSaved(deps.secrets.read());
    this.state = this.saved.tokens ? { state: 'signed-in' } : { state: 'signed-out' };
  }

  status(): LinearSignIn {
    return this.state;
  }

  /**
   * Opens Linear's sign-in page and waits for the browser to come back to a
   * one-off local address with the code. Resolves once signed in.
   */
  signIn(): Promise<void> {
    this.signingIn ??= this.runSignIn().finally(() => {
      this.signingIn = null;
    });
    return this.signingIn;
  }

  async signOut(): Promise<void> {
    if (this.signingIn) {
      this.abortSignIn?.(new Error('Signed out instead.'));
      await this.signingIn.catch(() => undefined);
    }
    await this.disconnect();
    this.saved = {};
    this.persist();
    this.issues.clear();
    this.priorities.clear();
    this.sources = null;
    this.clients.clear();
    this.clientsAskedAt = 0;
    this.found.clear();
    this.setState({ state: 'signed-out' });
  }

  /** Initiatives and open projects, for a room's source. */
  async listSources(): Promise<LinearSourceOption[]> {
    const [initiatives, projects] = await Promise.all([
      this.paged('list_initiatives', { fields: ['id', 'name'], limit: 250 }, 'initiatives'),
      this.paged('list_projects', { fields: ['id', 'name', 'initiatives', 'status'], limit: 50 }, 'projects'),
    ]);
    this.clients = new Map([
      ...initiatives.map((i) => [`initiative:${str(i.id)}`, str(i.name)] as const),
      ...projects.map((p) => {
        const only = Array.isArray(p.initiatives) && p.initiatives.length === 1;
        return [`project:${str(p.id)}`, (only && names(p.initiatives)) || null] as const;
      }),
    ]);
    this.sources = [
      ...initiatives.map((i) => ({ kind: 'initiative' as const, id: str(i.id), name: str(i.name) })),
      ...projects
        .filter((p) => !closedProject(p))
        .map((p) => ({
          kind: 'project' as const,
          id: str(p.id),
          name: str(p.name),
          under: names(p.initiatives) || undefined,
        })),
    ].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    return this.sources;
  }

  /**
   * The client a room's source is for, as Linear last told it, without
   * waiting. Null if it hasn't told (it's asked in the background, for next
   * time) or can't tell.
   */
  knownClient(source: LinearSource | null): string | null {
    if (!source) return null;
    const client = this.clients.get(`${source.kind}:${source.id}`);
    if (
      client === undefined &&
      this.state.state === 'signed-in' &&
      Date.now() - this.clientsAskedAt > CLIENTS_RETRY_MS
    ) {
      this.clientsAskedAt = Date.now();
      this.listSources().catch(() => undefined);
    }
    return client ?? null;
  }

  /** A source's open issues: from memory if fetched in the last minute, unless `refresh`. */
  async roomIssues(source: LinearSource | null, refresh = false): Promise<RoomIssues> {
    if (!source) return { state: 'no-source' };
    if (this.state.state !== 'signed-in') return { state: 'signed-out' };
    const key = `${source.kind}:${source.id}`;
    try {
      let hit = this.issues.get(key);
      if (!hit || refresh || Date.now() - hit.at > ISSUES_FRESH_MS) {
        hit = { at: Date.now(), issues: await this.fetchIssues(source) };
        this.issues.set(key, hit);
        for (const i of hit.issues) this.priorities.set(issueKey(i.id), { at: hit.at, priority: i.priority });
        this.told(hit.issues, hit.at);
      }
      // A refresh also picks up a renamed or new source.
      if (refresh) this.sources = null;
      return {
        state: 'ok',
        sourceName: await this.sourceName(source),
        issues: hit.issues,
        fetchedAt: hit.at,
      };
    } catch (err) {
      if (this.state.state !== 'signed-in') return { state: 'signed-out' };
      return { state: 'error', error: message(err) };
    }
  }

  /**
   * An issue's priority as Linear has it (1 urgent … 4 low, 0 none): as told
   * in the last minute (a room's issues, or an earlier lookup), else asked of
   * Linear. When Linear can't say (signed out, failing or slow, no such
   * issue): as last told (knownPriority), else null.
   */
  async priority(issueId: string): Promise<number | null> {
    issueId = issueKey(issueId);
    const known = this.priorities.get(issueId);
    if (known && Date.now() - known.at <= ISSUES_FRESH_MS) return known.priority;
    if (this.state.state !== 'signed-in') return known?.priority ?? null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        this.call('get_issue', { id: issueId, fields: ['id', 'priority', 'project'] }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Linear took too long.')), PRIORITY_TIMEOUT_MS);
        }),
      ]);
      const issue = toIssue(res);
      this.priorities.set(issueId, { at: Date.now(), priority: issue.priority });
      this.told([issue], Date.now());
      return issue.priority;
    } catch {
      return known?.priority ?? null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The person's lookup: an issue by its ID (whatever its status: time on a
   * done one is rework), else open issues with these words. What it finds is
   * kept (lookedUp), as main takes a picked issue from there.
   */
  async searchIssues(query: string): Promise<IssueSearch> {
    if (this.state.state !== 'signed-in') return { state: 'signed-out' };
    const q = query.trim();
    try {
      let issues: LinearIssue[];
      if (ISSUE_ID.test(q)) {
        try {
          issues = [toIssue(await this.call('get_issue', { id: q.toUpperCase(), fields: ISSUE_FIELDS }))];
        } catch (err) {
          // Linear answered: there's no such issue.
          if (err instanceof LinearToolError) issues = [];
          else throw err;
        }
      } else {
        const res = await this.call('list_issues', { query: q, limit: SEARCH_LIMIT, fields: ISSUE_FIELDS });
        issues = (Array.isArray(res.issues) ? (res.issues as Record<string, unknown>[]) : [])
          .map(toIssue)
          .filter(isOpen);
      }
      for (const i of issues) {
        this.found.delete(issueKey(i.id));
        this.found.set(issueKey(i.id), i);
      }
      for (const id of [...this.found.keys()].slice(0, Math.max(0, this.found.size - FOUND_MAX)))
        this.found.delete(id);
      this.told(issues, Date.now());
      return { state: 'ok', issues };
    } catch (err) {
      if (this.state.state !== 'signed-in') return { state: 'signed-out' };
      return { state: 'error', error: message(err) };
    }
  }

  /**
   * The issue as an agent's task carries it (issueBrief): its description
   * (with its Agent notes), related issues and comments, as Linear has them
   * now. Null when Linear can't say (signed out or the sign-in lapsed, failing,
   * slow, no such issue): the task goes without it, saying so (ISSUE_UNREACHED).
   */
  async issueBrief(issueId: string): Promise<string | null> {
    if (this.state.state !== 'signed-in') return null;
    issueId = issueKey(issueId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const [issue, comments] = await Promise.race([
        Promise.all([
          this.call('get_issue', { id: issueId, includeRelations: true }),
          this.call('list_comments', { issueId, orderBy: 'createdAt', limit: BRIEF_COMMENTS }),
        ]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Linear took too long.')), BRIEF_TIMEOUT_MS);
        }),
      ]);
      return issueBrief(issue, Array.isArray(comments.comments) ? comments.comments : []);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** An issue a lookup of the person's found, as Linear told it. */
  lookedUp(issueId: string): LinearIssue | null {
    return this.found.get(issueKey(issueId)) ?? null;
  }

  /**
   * Asks Linear these issues' projects, one at a time, telling each as it
   * comes (deps.projects). One Linear won't give (deleted, or its team out of
   * reach) is told as having none, or it would stay first in line and block
   * the rest on every run. Stops at the first other failure, throwing.
   */
  async fetchProjects(ids: readonly string[]): Promise<void> {
    for (const id of ids.map(issueKey)) {
      let project: string | null;
      try {
        project = toIssue(await this.call('get_issue', { id, fields: ['id', 'project'] })).project;
      } catch (err) {
        if (!(err instanceof LinearToolError)) throw err;
        project = null;
      }
      // Under the ID asked about, the one the app keeps it by, whatever ID Linear answers with.
      this.told([{ id, project }], Date.now());
    }
  }

  /** An issue's priority as Linear last told it, without asking: for checks that can't wait. Null if never told. */
  knownPriority(issueId: string): number | null {
    return this.priorities.get(issueKey(issueId))?.priority ?? null;
  }

  /**
   * Pull requests for issues in flight: the issue's Linear attachments, and
   * whatever `gh` finds on its branch (a PR Linear hasn't linked yet) in each
   * of `cwds`, its agent's worktrees (one per repo it works in).
   */
  async prLinks(items: Array<{ issueId: string; branch: string | null; cwds: string[] }>) {
    const out: Record<string, PrLink[]> = {};
    await Promise.all(
      items.map(async (it) => {
        const [linked, ...own] = await Promise.all([
          this.state.state === 'signed-in' ? this.attachments(it.issueId).catch(() => []) : [],
          ...(it.branch ? it.cwds.map((cwd) => ghPrs(it.branch!, cwd)) : []),
        ]);
        const seen = new Set<string>();
        out[it.issueId] = [...own.flat(), ...linked].filter((p) => !seen.has(p.url) && seen.add(p.url));
      }),
    );
    return out;
  }

  async close(): Promise<void> {
    await this.disconnect();
  }

  /** The source's name as Linear has it now; its id if the list can't be read. */
  private async sourceName(source: LinearSource): Promise<string> {
    const list = this.sources ?? (await this.listSources().catch(() => []));
    return list.find((s) => s.kind === source.kind && s.id === source.id)?.name ?? source.id;
  }

  private async attachments(issueId: string): Promise<PrLink[]> {
    const res = await this.call('get_issue', { id: issueKey(issueId), fields: ['id', 'attachments'] });
    const list = Array.isArray(res.attachments) ? (res.attachments as Record<string, unknown>[]) : [];
    return list
      .filter((a) => /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(str(a.url)))
      .map((a) => ({ url: str(a.url), title: str(a.title) || str(a.url) }));
  }

  private told(issues: ReadonlyArray<Pick<LinearIssue, 'id' | 'project'>>, at: number): void {
    if (issues.length)
      this.deps.projects?.(
        issues.map(({ id, project }) => ({ id, project })),
        at,
      );
  }

  private async fetchIssues(source: LinearSource): Promise<LinearIssue[]> {
    const projects =
      source.kind === 'project'
        ? [source.id]
        : (
            await this.paged(
              'list_projects',
              { initiative: source.id, fields: ['id', 'status'], limit: 50 },
              'projects',
            )
          )
            .filter((p) => !closedProject(p))
            .map((p) => str(p.id));
    const lists = await Promise.all(
      projects.map((project) =>
        this.paged(
          'list_issues',
          {
            project,
            limit: 250,
            fields: ISSUE_FIELDS,
          },
          'issues',
        ),
      ),
    );
    return lists.flat().map(toIssue);
  }

  /** Every page of a list tool's results, up to MAX_PAGES. */
  private async paged(tool: string, args: ToolArgs, key: string): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this.call(tool, cursor ? { ...args, cursor } : args);
      if (Array.isArray(res[key])) out.push(...(res[key] as Record<string, unknown>[]));
      if (res.hasNextPage !== true || typeof res.cursor !== 'string') break;
      cursor = res.cursor;
    }
    return out;
  }

  private call(tool: string, args: ToolArgs): Promise<Record<string, unknown>> {
    const run = this.queue.then(() => this.callNow(tool, args));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async callNow(tool: string, args: ToolArgs): Promise<Record<string, unknown>> {
    if (this.state.state !== 'signed-in') throw new Error('Not signed in to Linear.');
    let res: Awaited<ReturnType<Client['callTool']>>;
    try {
      res = await (await this.connect()).callTool({ name: tool, arguments: args });
    } catch (err) {
      await this.disconnect();
      if (signInRefused(err)) {
        this.setState({
          state: 'expired',
          error: 'Linear no longer accepts the app’s sign-in. Sign in again.',
        });
      }
      throw err;
    }
    const text = (res.content as Array<{ type: string; text?: string }> | undefined)
      ?.filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('');
    // The tool's own error (an issue that isn't there, say): the connection and sign-in are fine.
    if (res.isError) throw new LinearToolError(`Linear: ${text || 'the request failed'}`);
    return JSON.parse(text || '{}') as Record<string, unknown>;
  }

  private connect(): Promise<Client> {
    if (this.client) return Promise.resolve(this.client);
    this.connecting ??= (async () => {
      const client = new Client({ name: 'Two Maggots Estate', version: '1' });
      const transport = new StreamableHTTPClientTransport(new URL(this.serverUrl), {
        authProvider: new Provider(this, this.saved.redirectUrl, null),
      });
      await client.connect(transport);
      this.client = client;
      return client;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async disconnect(): Promise<void> {
    // A connection still being made would land after this and be used.
    await this.connecting?.catch(() => undefined);
    const c = this.client;
    this.client = null;
    await c?.close().catch(() => undefined);
  }

  private async runSignIn(): Promise<void> {
    await this.disconnect();
    const before = this.state;
    this.setState({ state: 'signing-in' });
    const state = randomBytes(16).toString('hex');
    let resolveCode!: (code: string) => void;
    let rejectCode!: (err: Error) => void;
    const code = new Promise<string>((res, rej) => {
      resolveCode = res;
      rejectCode = rej;
    });
    // It can end (timed out, signed out) before anything waits on it.
    code.catch(() => undefined);
    this.abortSignIn = rejectCode;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const ours = url.searchParams.get('state') === state;
      const ok = ours && url.searchParams.get('code');
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><meta charset="utf-8"><title>Two Maggots Estate</title><body style="font-family:sans-serif;padding:3em">${
          ok
            ? 'Signed in to Linear. You can close this tab and go back to Two Maggots Estate.'
            : 'Linear sign-in didn’t finish. Go back to Two Maggots Estate and try again.'
        }</body>`,
      );
      if (ok) resolveCode(url.searchParams.get('code') as string);
      // Only Linear knows the state: anything else calling here can't end the sign-in.
      else if (ours)
        rejectCode(new Error(url.searchParams.get('error_description') ?? 'Linear sign-in was cancelled.'));
    });
    const timer = setTimeout(
      () => rejectCode(new Error('Linear sign-in timed out: nothing came back from the browser.')),
      SIGN_IN_TIMEOUT_MS,
    );
    try {
      await new Promise<void>((res, rej) => server.once('error', rej).listen(0, '127.0.0.1', res));
      const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
      // A fresh sign-in: old tokens aren't offered (they're why it's signing in again).
      this.saved = { client: this.saved.client, redirectUrl: this.saved.redirectUrl };
      const provider = new Provider(this, redirect, state, (url) => this.deps.openBrowser(url.href));
      const first = await auth(provider, { serverUrl: this.serverUrl, scope: SCOPE });
      if (first === 'REDIRECT') {
        await auth(provider, { serverUrl: this.serverUrl, scope: SCOPE, authorizationCode: await code });
      }
      if (!this.saved.tokens) throw new Error('Linear didn’t hand over a sign-in.');
      this.issues.clear();
      this.priorities.clear();
      this.sources = null;
      this.setState({ state: 'signed-in' });
    } catch (err) {
      this.setState(before.state === 'signing-in' ? { state: 'signed-out' } : before);
      throw new Error(`Couldn’t sign in to Linear: ${message(err)}`, { cause: err });
    } finally {
      this.abortSignIn = null;
      clearTimeout(timer);
      server.close();
    }
  }

  /** For Provider. */
  get savedNow(): Saved {
    return this.saved;
  }

  save(patch: Partial<Saved>): void {
    this.saved = { ...this.saved, ...patch };
    this.persist();
  }

  private persist(): void {
    this.deps.secrets.write(Object.keys(this.saved).length ? JSON.stringify(this.saved) : null);
  }

  private setState(state: LinearSignIn): void {
    this.state = state;
    this.deps.changed(state);
  }
}

/** The SDK's view of the sign-in: what's saved, and (while signing in) the browser step. */
class Provider implements OAuthClientProvider {
  private verifier = '';

  constructor(
    private readonly svc: LinearService,
    private readonly redirect: string | undefined,
    private readonly stateValue: string | null,
    private readonly openBrowser?: (url: URL) => Promise<void>,
  ) {}

  get redirectUrl(): string | undefined {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Two Maggots Estate',
      redirect_uris: this.redirect ? [this.redirect] : [],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    };
  }

  state(): string {
    return this.stateValue ?? '';
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    const s = this.svc.savedNow;
    return s.redirectUrl === this.redirect ? s.client : undefined;
  }

  saveClientInformation(client: OAuthClientInformationMixed): void {
    this.svc.save({ client, redirectUrl: this.redirect });
  }

  tokens(): OAuthTokens | undefined {
    return this.svc.savedNow.tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.svc.save({ tokens });
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    // Outside a sign-in the person didn't ask for one: they choose when to go to the browser.
    if (!this.openBrowser) throw new UnauthorizedError('Sign in to Linear again.');
    await this.openBrowser(url);
  }

  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }

  codeVerifier(): string {
    return this.verifier;
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (scope === 'all' || scope === 'tokens') this.svc.save({ tokens: undefined });
    if (scope === 'all' || scope === 'client') this.svc.save({ client: undefined, redirectUrl: undefined });
  }
}

/** Pull requests `gh` finds for a branch, in the folder of its repo. None if gh isn't there or fails. */
function ghPrs(branch: string, cwd: string): Promise<PrLink[]> {
  return new Promise((resolve) => {
    execFile(
      'gh',
      ['pr', 'list', '--head', branch, '--state', 'all', '--limit', '5', '--json', 'url,title,state'],
      { cwd, timeout: 15_000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve([]);
        try {
          const list = JSON.parse(stdout) as Array<{ url: string; title: string; state: string }>;
          resolve(list.map((p) => ({ url: p.url, title: p.title, state: p.state })));
        } catch {
          resolve([]);
        }
      },
    );
  });
}

const STATUS_TYPES: LinearStatusType[] = [
  'triage',
  'backlog',
  'unstarted',
  'started',
  'completed',
  'canceled',
];

export function toIssue(r: Record<string, unknown>): LinearIssue {
  const type = str(r.statusType) as LinearStatusType;
  const priority = r.priority as { value?: unknown } | number | null | undefined;
  return {
    id: str(r.id),
    title: str(r.title),
    url: str(r.url),
    branch: str(r.gitBranchName) || null,
    project: projectName(r.project),
    status: str(r.status),
    statusType: STATUS_TYPES.includes(type) ? type : 'backlog',
    priority: Number(typeof priority === 'object' && priority ? priority.value : priority) || 0,
    dueDate: typeof r.dueDate === 'string' ? r.dueDate : null,
  };
}

/** Linear's tool answered with an error of its own (no such issue, say), not a failed connection or sign-in. */
class LinearToolError extends Error {}

/** A project's name, as list_issues gives it (a string), or as an object with one (a guess for get_issue, which isn't documented). */
function projectName(v: unknown): string | null {
  if (typeof v === 'string') return v || null;
  const name = (v as { name?: unknown } | null | undefined)?.name;
  return typeof name === 'string' && name ? name : null;
}

function closedProject(p: Record<string, unknown>): boolean {
  const type = (p.status as { type?: unknown } | undefined)?.type;
  return type === 'completed' || type === 'canceled';
}

function names(list: unknown): string {
  return Array.isArray(list) ? list.map((x) => str((x as { name?: unknown }).name)).join(', ') : '';
}

/** Linear turned the sign-in down, rather than the network or the server failing. */
function signInRefused(err: unknown): boolean {
  return (
    err instanceof UnauthorizedError ||
    err instanceof OAuthError ||
    (err instanceof StreamableHTTPError && err.code === 401)
  );
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A name Linear gives as a string or as an object with one (a status, a person, an issue). */
function named(v: unknown): string {
  if (typeof v === 'string') return v;
  if (!v || typeof v !== 'object') return '';
  const o = v as Record<string, unknown>;
  return str(o.name) || str(o.displayName) || str(o.identifier) || str(o.title);
}

/** An issue a relation points at, as "GRN-42 (its title)". */
function relatedIssue(v: unknown): string {
  if (!v || typeof v !== 'object') return str(v);
  const o = v as Record<string, unknown>;
  const id = str(o.identifier) || str(o.id);
  const title = str(o.title);
  return title ? `${id} (${title})` : id;
}

/**
 * One line per related issue. Linear's MCP doesn't document the shape, so it
 * takes either a list of relations ({type, issue | relatedIssue}) or lists of
 * issues by kind ({blocks: [...], relatedTo: [...]}).
 */
function relationLines(rel: unknown): string[] {
  if (Array.isArray(rel))
    return rel.flatMap((r) => {
      if (!r || typeof r !== 'object') return [];
      const o = r as Record<string, unknown>;
      const other = relatedIssue(o.relatedIssue ?? o.issue);
      return other ? [`- ${str(o.type) || 'related'}: ${other}`] : [];
    });
  if (rel && typeof rel === 'object')
    return Object.entries(rel as Record<string, unknown>).flatMap(([kind, list]) =>
      (Array.isArray(list) ? list : [list]).flatMap((i) => {
        const other = relatedIssue(i);
        return other ? [`- ${kind}: ${other}`] : [];
      }),
    );
  return [];
}

/**
 * An issue as an agent's task carries it, from get_issue (with relations) and
 * list_comments: what it says first, as the cap cuts from the end, with a link
 * to the rest. Agent notes are in the description, so they come with it.
 */
export function issueBrief(
  issue: Record<string, unknown>,
  comments: unknown[],
  cap = ISSUE_BRIEF_CAP,
): string {
  const id = str(issue.identifier) || str(issue.id);
  const url = str(issue.url);
  const status = named(issue.status);
  const parts = [
    `${id}: ${str(issue.title)}${status ? ` (${status})` : ''}${url ? `\n${url}` : ''}`,
    str(issue.description).trim() || '(No description.)',
  ];
  const related = relationLines(issue.relations);
  if (related.length) parts.push(`Related issues:\n${related.join('\n')}`);
  const said = comments.flatMap((c) => {
    if (!c || typeof c !== 'object') return [];
    const o = c as Record<string, unknown>;
    const body = str(o.body).trim();
    if (!body) return [];
    const quoted = str(o.quotedText).trim();
    const who = named(o.author) || 'Someone';
    const when = str(o.createdAt).slice(0, 10);
    return [`${who}${when ? `, ${when}` : ''}:${quoted ? ` (on "${quoted}")` : ''}\n${body}`];
  });
  if (said.length) parts.push(`Comments, oldest first:\n\n${said.join('\n\n')}`);
  const text = parts.join('\n\n');
  if (text.length <= cap) return text;
  const more = `\n\n… That's the first ${cap.toLocaleString('en-US')} characters: read the rest in Linear${url ? ` (${url})` : ''}.`;
  return text.slice(0, Math.max(0, cap - more.length)).trimEnd() + more;
}
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function parseSaved(raw: string | null): Saved {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Saved;
  } catch {
    return {};
  }
}
