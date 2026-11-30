import { AdapterRegistrationHandle, ContentBlock, GenerateOptions, LlmAdapter, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, RetryPolicyConfig, StreamChunk, offloadedImageText } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";
import { Context } from "@deepseek-ai/cordis";
import { AttachmentStore } from "@deepseek-ai/dsh-attachment";
//#region src/plugin-config.d.ts
interface Config {
  streamIdleTimeoutMs?: number;
  retryPolicy?: RetryPolicyConfig;
  nativeTools?: boolean;
  nativeSearch?: boolean;
  disableImageUpload?: boolean;
  imageSlidingWindow?: boolean;
  maxFreshImages?: number;
}
declare const Config: z<Config>;
//#endregion
//#region src/envelope.d.ts
declare function createCcaSession(endpoint?: string): CcaSession;
type RequestEnvelope = {
  requestId: string;
  labels: Record<string, string>;
  sessionId: string;
  step: number;
};
declare function streamGenerateContentUrl(endpoint: string): string;
type CcaRequestBody = {
  project: string;
  model: string;
  request: Record<string, unknown>;
  requestType: 'agent';
  userAgent: 'antigravity';
  requestId: string;
};
declare function buildCcaBody(projectId: string, input: CcaGenerateInput, envelope: RequestEnvelope): CcaRequestBody;
//#endregion
//#region src/cca-client.d.ts
type CcaFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
type CcaClientOptions = {
  session: CcaSession;
  fetch?: CcaFetch;
  userAgent?: () => string;
  now?: () => number;
};
declare class CcaClient {
  readonly session: CcaSession;
  private readonly fetchImpl;
  private readonly userAgent;
  private readonly now;
  private lastExecutionId;
  constructor(options: CcaClientOptions);
  chat(oauth: AntigravityOAuth, input: ChatGenerateInput, signal?: AbortSignal): AsyncIterable<CcaEvent>;
  search(oauth: AntigravityOAuth, input: SearchGenerateInput, signal?: AbortSignal): AsyncIterable<CcaEvent>;
  private endpoints;
  private headers;
  private generate;
}
//#endregion
//#region src/types.d.ts
type CcaKind = 'chat' | 'search';
type AntigravityGrant = {
  type: 'oauth';
  access: string;
  refresh: string;
  expires: number;
  projectId?: string;
  email?: string;
};
type AntigravityOAuth = AntigravityGrant & {
  projectId: string;
};
type CcaSession = {
  agentId: string;
  trajectoryId: string;
  stepIndex: number;
  sessionId: string;
  lastGoodEndpoint: string;
};
type PublicModelId = 'gemini-4-argon' | 'gemini-3.8-flash' | 'gemini-3.7-flash' | 'gemini-3.5-flash' | 'claude-sonnet-4-6' | 'claude-opus-4-6-thinking' | 'gemini-2.5-pro' | 'gpt-oss-120b-medium' | (string & {});
type ChatWireModelId = 'gemini-4-argon-low' | 'gemini-4-argon-medium' | 'gemini-4-argon-high' | 'gemini-3.8-flash-low' | 'gemini-3.8-flash-medium' | 'gemini-3.8-flash-high' | 'gemini-3.7-flash-low' | 'gemini-3.7-flash-medium' | 'gemini-3.7-flash-high' | 'gemini-3.5-flash-extra-low' | 'gemini-3.5-flash-low' | 'gemini-3-flash-agent' | (string & {});
type GeminiPart = {
  text: string;
  thought?: boolean;
  thoughtSignature?: string;
} | {
  functionCall: {
    name: string;
    args: Record<string, unknown>;
    id?: string;
  };
  thoughtSignature?: string;
} | {
  functionResponse: {
    name: string;
    response: Record<string, unknown>;
    id?: string;
    parts?: GeminiInlineDataPart[];
  };
} | GeminiInlineDataPart;
/** The only part shape Gemini accepts inside `functionResponse.parts`. */
type GeminiInlineDataPart = {
  inlineData: {
    mimeType: string;
    data: string;
  };
};
type GeminiContent = {
  role: 'user' | 'model';
  parts: GeminiPart[];
};
type FunctionToolDeclaration = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};
type ChatGenerateInput = {
  kind: 'chat';
  model: ChatWireModelId;
  contents: GeminiContent[];
  system?: string;
  functions: readonly FunctionToolDeclaration[];
  thinkingLevel?: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';
};
type SearchGenerateInput = {
  kind: 'search';
  model: ChatWireModelId;
  query: string;
  thinkingLevel?: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';
};
type CcaGenerateInput = ChatGenerateInput | SearchGenerateInput;
type CcaUsage = {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
};
type CcaEvent = {
  type: 'text';
  text: string;
} | {
  type: 'thought';
  text: string;
} | {
  type: 'functionCall';
  id?: string;
  name: string;
  args: Record<string, unknown>;
  thoughtSignature?: string;
} | {
  type: 'inlineImage';
  mimeType: string;
  data: string;
} | {
  type: 'usage';
  usage: CcaUsage;
} | {
  type: 'finish';
  reason: string;
  responseId?: string;
} | {
  type: 'error';
  code?: number;
  message: string;
};
type AccountSummary = {
  id: string;
  email?: string;
  projectId?: string;
  expiresAt?: string;
  ready: boolean;
  limited: boolean;
  dead: boolean;
  /** Google disabled the account for a Terms of Service violation; it is never selected. */
  banned?: boolean;
  /** The user turned the account off: never selected, and no request is made for it. */
  disabled?: boolean;
  hasArgon?: boolean;
};
type QuotaBucket = {
  bucketId: string;
  displayName?: string;
  window: string;
  remainingFraction: number;
  resetTime?: string;
  description?: string;
};
type QuotaGroup = {
  displayName: string;
  description?: string;
  buckets: QuotaBucket[];
};
type AccountQuotaSummary = {
  accountId: string;
  email?: string;
  ok: boolean;
  error?: string;
  groups?: QuotaGroup[];
};
type AntigravityStatus = {
  status: 'signed-out';
  accounts: [];
} | {
  status: 'signing-in';
  url?: string;
  accounts: AccountSummary[];
} | {
  status: 'error';
  message: string;
  accounts: AccountSummary[];
} | {
  status: 'signed-in';
  activeId: string;
  message?: string;
  accounts: AccountSummary[];
};
type AntigravityLease = {
  oauth: AntigravityOAuth;
  accountId: string;
  email?: string;
  cca: CcaClient;
};
//#endregion
//#region src/store.d.ts
interface AdvancedSettings {
  defaultReasoningEffort: 'low' | 'medium' | 'high';
  modelContextWindow: number;
  switchingStrategy: 'failover_429' | 'proactive_threshold' | 'round_robin' | 'manual';
  proactiveThreshold: number;
  enabledModels?: PublicModelId[];
}
/**
 * `bannedAt`: when Google disabled this account for a ToS violation. Token refreshes still succeed, so it must persist.
 * `disabled`: the user turned the account off; the plugin sends nothing to Google for it.
 */
type StoredAccount = AntigravityGrant & {
  id: string;
  addedAt?: string;
  hasArgon?: boolean;
  bannedAt?: string;
  disabled?: boolean;
};
declare function antigravityAuthPath(dshHome?: string): string;
declare class AntigravityCredentialStore {
  readonly filename: string;
  constructor(filename?: string);
  private readParsed;
  private writeDocument;
  list(): Promise<StoredAccount[]>;
  active(): Promise<StoredAccount | undefined>;
  get(id: string): Promise<StoredAccount | undefined>;
  add(grant: AntigravityGrant): Promise<StoredAccount>;
  update(id: string, patch: Partial<Omit<StoredAccount, 'id'>>): Promise<StoredAccount>;
  setActive(id: string): Promise<void>;
  remove(id: string): Promise<StoredAccount>;
  getAdvanced(): Promise<AdvancedSettings>;
  setAdvanced(settings: Partial<AdvancedSettings>): Promise<AdvancedSettings>;
}
//#endregion
//#region src/network.d.ts
type NetworkSettings = {
  mode: 'auto' | 'direct' | 'proxy';
  url: string;
};
declare class AntigravityNetwork {
  readonly filename: string;
  private agents;
  constructor(filename: string);
  read(): Promise<NetworkSettings>;
  save(value: unknown): Promise<void>;
  snapshot(): Promise<{
    effective: string;
    mode: "auto" | "direct" | "proxy";
    url: string;
  }>;
  fetch: typeof fetch;
  dispose(): Promise<void>;
}
//#endregion
//#region src/web2api/types.d.ts
interface Web2ApiSettings {
  enabled: boolean;
  baseUrl: string;
  apiKey?: string;
  models: string[];
  enableImageTool: boolean;
  timeoutMs?: number;
}
interface Web2ApiTestResult {
  ok: boolean;
  latencyMs: number;
  models?: string[];
  error?: string;
}
//#endregion
//#region src/web2api/store.d.ts
declare class AntigravityWeb2ApiStore {
  readonly filename: string;
  constructor(filename: string);
  read(): Promise<Web2ApiSettings>;
  save(settings: unknown): Promise<Web2ApiSettings>;
  testConnection(settings: Partial<Web2ApiSettings>): Promise<Web2ApiTestResult>;
}
//#endregion
//#region src/api-server/types.d.ts
interface ApiServerSettings {
  enabled: boolean;
  host: string;
  port: number;
  apiKey: string;
  /** Most chat requests accepted in any 60 minutes; 0 = no limit. */
  hourlyLimit: number;
  /** Most chat requests accepted in any 24 hours; 0 = no limit. */
  dailyLimit: number;
}
interface ApiServerStatus {
  running: boolean;
  host: string;
  port: number;
  error?: string;
  /** Chat requests accepted in the last 60 minutes and 24 hours (since the plugin started). */
  requestsLastHour?: number;
  requestsLastDay?: number;
}
//#endregion
//#region src/api-server/store.d.ts
declare class AntigravityApiServerStore {
  readonly filename: string;
  constructor(filename: string);
  read(): Promise<ApiServerSettings>;
  save(settings: unknown): Promise<ApiServerSettings>;
}
//#endregion
//#region src/api-server/server.d.ts
declare class AntigravityApiServer {
  private readonly session;
  private readonly store;
  private server;
  private status;
  constructor(session: AntigravitySession, store: AntigravityApiServerStore);
  /** Start times of accepted chat requests in the last 24 hours, oldest first. */
  private accepted;
  getStatus(): ApiServerStatus;
  /**
   * Count one chat request against the limits. Returns the seconds to wait when a limit is
   * reached; a refused request is not counted.
   */
  private admit;
  start(): Promise<ApiServerStatus>;
  private listen;
  stop(): Promise<void>;
  private getEffectiveEnabledModels;
  private authenticate;
  private handleRequest;
  /**
   * Pull the first upstream event before any response header is sent, so a banned or rate-limited
   * account can still be swapped for another one. After the first event, the stream is committed.
   */
  private openWithFailover;
  /** Official CLI route, mapped onto the event shape the response writers already consume. */
  private agyEvents;
  /** Gateway route: forward the OpenAI request as it is and relay the gateway's answer. */
  private proxyToGateway;
  private handleChatCompletions;
}
//#endregion
//#region src/manager/store.d.ts
/**
 * Route model requests through a local OpenAI-compatible gateway (Antigravity Manager) instead of
 * calling Cloud Code Assist directly. The gateway owns its own account pool and failover.
 */
/** How the main provider reaches Google: the plugin itself, a local gateway, or the official agy CLI. */
type RouteKind = 'direct' | 'gateway' | 'agy';
interface ManagerSettings {
  route: RouteKind;
  /** Legacy mirror of `route === 'gateway'`, kept so older settings files and callers still work. */
  enabled: boolean;
  /** OpenAI-style base URL ending in `/v1`; empty until the user sets one. */
  baseUrl: string;
  apiKey: string;
  /** Path of the official Antigravity CLI binary used by the `agy` route. */
  agyPath: string;
  /**
   * On the `agy` route, send DSH's session-title requests to Google. Off: the plugin refuses them
   * without a model call and DSH keeps its own title (the first words of the first prompt).
   */
  agyTitles: boolean;
  /**
   * On the `agy` route, rewrite known sentences that make Google refuse the request with a 429
   * (see agy/prompt-rewrite.ts): the built-in rules plus `agyPromptRewrites`. Off by default.
   */
  agyPromptRewrite: boolean;
  /** Extra plain-text rules for `agyPromptRewrite`, edited in the settings file. At most 50. */
  agyPromptRewrites: Array<{
    find: string;
    replace: string;
  }>;
  /** agy account for the `agy` route (a folder name, see agy/accounts.ts); "" is the default account. */
  agyAccount: string;
}
declare class AntigravityManagerStore {
  readonly filename: string;
  private cached?;
  constructor(filename: string);
  /**
   * The adapter reads this on every request, so a short cache avoids a disk read per turn.
   * `save()` refreshes it, so a toggle in the UI takes effect immediately.
   */
  read(): Promise<ManagerSettings>;
  /**
   * Merge a UI patch. `apiKey` omitted keeps the stored key; an empty string clears it.
   * Throws on an invalid URL so the UI can show the reason.
   */
  save(patch: unknown): Promise<ManagerSettings>;
}
//#endregion
//#region src/models.d.ts
interface ModelCatalogItem {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  description?: string;
  supportsImages?: boolean;
  supportsThinking?: boolean;
  thinkingBudget?: number;
}
//#endregion
//#region src/session.d.ts
type FetchImpl = typeof fetch;
declare class ThoughtSignatureStore implements ReadonlyMap<string, string> {
  private readonly signatures;
  private readonly filename;
  private saveTimer;
  constructor(filename: string);
  private load;
  get(id: string): string | undefined;
  set(id: string, signature: string): this;
  has(id: string): boolean;
  delete(id: string): boolean;
  clear(): void;
  get size(): number;
  forEach(callbackfn: (value: string, key: string, map: ReadonlyMap<string, string>) => void, thisArg?: unknown): void;
  [Symbol.iterator](): IterableIterator<[string, string]>;
  entries(): IterableIterator<[string, string]>;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  private scheduleSave;
}
declare class AntigravitySession {
  readonly store: AntigravityCredentialStore;
  readonly thoughtSignatures: ThoughtSignatureStore;
  readonly network: AntigravityNetwork;
  readonly web2api: AntigravityWeb2ApiStore;
  readonly apiServerStore: AntigravityApiServerStore;
  readonly manager: AntigravityManagerStore;
  readonly apiServer: AntigravityApiServer;
  private readonly fetchImpl;
  private readonly runtimes;
  private readonly precheckAt;
  private readonly precheckInFlight;
  private readonly refreshAttempts;
  private login;
  private operation;
  private cancellation;
  private listening;
  private pendingUrl;
  private pendingState;
  private callbackServer;
  private serviceError;
  private completing;
  private eligibility;
  constructor(store: AntigravityCredentialStore, fetchImpl?: FetchImpl);
  private runtimeFor;
  isArgonCapable(account: StoredAccount): boolean;
  noteArgonRejected(accountId: string): void;
  findArgonAccount(exclude?: string | ReadonlySet<string>): Promise<StoredAccount | undefined>;
  private selectAccountForStrategy;
  acquire(options?: {
    model?: string;
  }): Promise<AntigravityLease | undefined>;
  acquireForAccount(accountId: string): Promise<AntigravityLease | undefined>;
  /**
   * Find the account with the best remaining quota (optionally excluding one account or filtering by min threshold).
   * Inspired by ~/.dsh/scripts/antigravity_quota.mjs.
   */
  findBestAccount(options?: {
    excludeId?: string;
    minScore?: number;
    family?: 'gemini' | '3p' | 'any';
  }): Promise<StoredAccount | undefined>;
  findFailoverAccount(excludeAccountId: string, now?: number): Promise<StoredAccount | undefined>;
  hasReadyAccount(): Promise<boolean>;
  noteRateLimited(accountId: string): void;
  noteAuthRejected(accountId: string): void;
  /**
   * Google disabled this account (`TOS_VIOLATION`). Persist it: token refresh keeps working for a
   * banned account, so a runtime flag alone would be cleared and the account picked again.
   */
  noteBanned(accountId: string): Promise<void>;
  snapshot(): Promise<AntigravityStatus>;
  private summarizeAccounts;
  private precheckAccount;
  credential(): Promise<AntigravityOAuth | undefined>;
  refreshIfNeeded(now?: number): Promise<AntigravityOAuth | undefined>;
  private refreshGrant;
  private refreshGrantForAccount;
  switchAccount(accountId: string): Promise<AntigravityStatus>;
  /**
   * The user's off switch for one account. An account that is off is never selected, and the
   * plugin makes no request for it (no model call, no quota check, no token refresh).
   */
  setAccountEnabled(accountId: string, enabled: boolean): Promise<AntigravityStatus>;
  removeAccount(accountId: string): Promise<AntigravityStatus>;
  signIn(): Promise<{
    url: string;
  }>;
  waitUntilSettled(): Promise<void>;
  complete(raw: string): Promise<AntigravityStatus>;
  private finishCode;
  retryEligibility(): Promise<AntigravityStatus>;
  cancel(): Promise<void>;
  signOut(): Promise<void>;
  dispose(): Promise<void>;
  private startLogin;
  private runLogin;
  private listenForCallback;
  private stopCallbackServer;
  private cachedAdvanced?;
  private cachedQuotas?;
  private roundRobinCursor;
  getAdvancedSettings(): Promise<AdvancedSettings>;
  saveAdvancedSettings(settings: Partial<AdvancedSettings>): Promise<AdvancedSettings>;
  retrieveAllQuotas(options?: {
    force?: boolean;
  }): Promise<Record<string, AccountQuotaSummary>>;
  private availableModelsCache?;
  private availableModelsFailedAt;
  private availableModelsInflight?;
  /**
   * The model picker calls this often. A failed upstream fetch backs off for a minute, and
   * concurrent callers share one fetch, so a flaky upstream never stalls every model lookup.
   */
  getAvailableModels(): Promise<ModelCatalogItem[]>;
  private fetchAvailableModelsFromUpstream;
}
//#endregion
//#region src/image-input.d.ts
type ImageContentBlock = Extract<ContentBlock, {
  type: 'image';
}>;
type ImageRef = ImageContentBlock['attachment'];
type ImageAccessResolver = (ref: ImageRef) => Parameters<typeof offloadedImageText>[1];
//#endregion
//#region src/adapter.d.ts
interface AntigravityAdapterOptions {
  nativeTools: boolean;
  nativeSearch: boolean;
  streamIdleTimeoutMs?: number;
  resolveAttachments?: () => AttachmentStore | undefined;
  resolveImageAccess?: ImageAccessResolver;
  disableImageUpload?: boolean;
  imageSlidingWindow?: boolean;
  maxFreshImages?: number;
}
declare class AntigravityAdapter extends LlmAdapter {
  private readonly session;
  private readonly options;
  private readonly badImageIds;
  constructor(session: AntigravitySession, options: AntigravityAdapterOptions);
  providerInfo(provider: string): LlmProviderInfo;
  listModels(provider: string): Promise<readonly LlmModelInfo[]>;
  resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo>;
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
  private assertImageBudget;
  private idleTimeoutFor;
  /**
   * Native bridge: send the request to the local Antigravity Manager (OpenAI-compatible) instead
   * of Cloud Code Assist. The gateway runs its own account pool and failover, so none of the
   * direct-path account logic applies here.
   */
  private streamViaBridge;
  /**
   * Official CLI route: hand the request to Google's own `agy` binary, signed in as the user
   * (see agy/turn.ts). Text streams as it is written; DSH runs the validated tool calls.
   */
  private streamViaAgy;
  private tryFailoverLease;
  private streamWithFailover;
  private handleThoughtEvent;
  private handleTextEvent;
  private handleFunctionCallEvent;
  private emitChat;
  private collectSearch;
  private closeText;
  private closeThought;
  private emitImage;
}
declare function createAntigravityAdapter(session: AntigravitySession, options: AntigravityAdapterOptions): AntigravityAdapter;
//#endregion
//#region src/web2api/adapter.d.ts
declare const WEB2API_ROUTE = "agy-web";
declare class Web2ApiAdapter extends LlmAdapter {
  private readonly getSettings;
  private readonly resolveAttachments?;
  private readonly resolveImageAccess?;
  private readonly client;
  constructor(getSettings: () => Promise<Web2ApiSettings>, resolveAttachments?: (() => AttachmentStore | undefined) | undefined, resolveImageAccess?: ImageAccessResolver | undefined);
  providerInfo(provider: string): LlmProviderInfo;
  listModels(provider: string): Promise<readonly LlmModelInfo[]>;
  resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo>;
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}
//#endregion
//#region src/auth-routes.d.ts
interface AuthRouteOptions {
  onAuthChanged?: () => void | Promise<void>;
}
declare function registerAntigravityAuthRoutes(ctx: Context, session: AntigravitySession, options?: AuthRouteOptions): void;
//#endregion
//#region src/ids.d.ts
declare const AUTH_FILENAME = ".dsh-antigravity-oauth.json";
declare const HARNESS_ROUTE = "agy-google-antigravity";
declare const BOOT_MARKER = "[my-plugins/dsh-antigravity-oauth] loaded";
declare const AUTH_STATUS_PATH = "/plugins/dsh-antigravity-oauth/auth/status";
declare const AUTH_LOGIN_PATH = "/plugins/dsh-antigravity-oauth/auth/login";
declare const AUTH_COMPLETE_PATH = "/plugins/dsh-antigravity-oauth/auth/complete";
declare const AUTH_LOGOUT_PATH = "/plugins/dsh-antigravity-oauth/auth/logout";
//#endregion
//#region src/oauth.d.ts
declare const SCOPES: readonly ["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile", "https://www.googleapis.com/auth/cclog", "https://www.googleapis.com/auth/experimentsandconfigs"];
declare const LOAD_CODE_ASSIST_BODY: Readonly<{
  metadata: {
    ideType: string;
  };
}>;
declare function authorizationUrl(state: string, redirectUri?: string): string;
//#endregion
//#region src/search-turn.d.ts
declare const SEARCH_FOLLOW_UP_LIMIT = 3;
declare const SEARCH_CONTINUE_GUIDANCE = "Search results are source material for you, not the user-facing answer. Continue the original task. Reply in the same language the user used. Use other tools if you still need local files or commands.";
type SearchTurnCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  thoughtSignature?: string;
};
declare function appendSearchTurns(contents: readonly GeminiContent[], calls: readonly SearchTurnCall[], results: readonly string[]): GeminiContent[];
declare function appendSearchMemo(contents: readonly GeminiContent[], query: string, result: string): GeminiContent[];
declare const THOUGHT_ONLY_CONTINUE = "You produced only internal reasoning and stopped. Continue the original user task now. If you need public documentation or current product facts, call search_web. Then answer in the same language the user used. Do not stop after thinking.";
declare const SEARCH_ANSWER_GUIDANCE = "You already ran web search. The results above are source material. Answer the user now in their language. Do not call search_web. Use other tools only if you still need local files.";
declare function withoutSearchWeb(functions: readonly FunctionToolDeclaration[]): FunctionToolDeclaration[];
declare function appendSearchDossier(contents: readonly GeminiContent[], rounds: readonly {
  query: string;
  result: string;
}[]): GeminiContent[];
declare function appendContinueMemo(contents: readonly GeminiContent[]): GeminiContent[];
//#endregion
//#region src/index.d.ts
type NativeAssembly = {
  tools: {
    name: string;
  }[];
  sections: {
    name: string;
    text: string;
  }[];
};
type NativeAssembleContext = {
  agent?: {
    options?: {
      provider?: string;
    };
  };
};
declare module '@deepseek-ai/cordis' {
  interface Events {
    'system-prompt/assemble'(assembly: NativeAssembly, context: NativeAssembleContext, next: () => Promise<NativeAssembly>): Promise<NativeAssembly>;
  }
}
declare const name = "llm-antigravity-oauth";
declare const inject: string[];
declare function syncAuthenticatedRoute(session: AntigravitySession, registration: AdapterRegistrationHandle, web2apiRegistration?: AdapterRegistrationHandle): Promise<void>;
declare function apply(ctx: Context, config: Config): void;
//#endregion
export { AUTH_COMPLETE_PATH, AUTH_FILENAME, AUTH_LOGIN_PATH, AUTH_LOGOUT_PATH, AUTH_STATUS_PATH, AntigravityCredentialStore, type AntigravityOAuth, AntigravitySession, BOOT_MARKER, CcaClient, type CcaKind, type CcaSession, Config, type Config as PluginConfig, HARNESS_ROUTE, LOAD_CODE_ASSIST_BODY, SCOPES, SEARCH_ANSWER_GUIDANCE, SEARCH_CONTINUE_GUIDANCE, SEARCH_FOLLOW_UP_LIMIT, THOUGHT_ONLY_CONTINUE, WEB2API_ROUTE, Web2ApiAdapter, antigravityAuthPath, appendContinueMemo, appendSearchDossier, appendSearchMemo, appendSearchTurns, apply, authorizationUrl, buildCcaBody, createAntigravityAdapter, createCcaSession, inject, name, registerAntigravityAuthRoutes, streamGenerateContentUrl, syncAuthenticatedRoute, withoutSearchWeb };