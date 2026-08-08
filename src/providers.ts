// Where VUXIOCODE can get a model from, and the order it tries them in.
//
// Ollama, LM Studio and llama.cpp all expose an OpenAI-compatible /v1
// endpoint, so they share one adapter and differ only by base URL. Writing
// three near-identical clients for one protocol would be three things to keep
// in sync instead of one.
//
// LOCAL_PROVIDERS never reads a credential -- a local provider does not need
// one, so on a normal run there is no key on this machine to leak, forward,
// or accidentally commit. Anything that talks to somebody else's server (an
// API-key host, or an OAuth proxy like a locally-run ChatGPT bridge) is a
// *hosted* provider instead: opt-in only, built from hostedProvidersFromEnv
// below, never silently added to the default fallback chain a plain
// `vuxiocode` run tries.

export type Provider = {
  readonly name: string;
  readonly baseUrl: string;
  /** Shown when this provider cannot be reached, so the fix is obvious. */
  readonly hint: string;
  /** Unset (or 'local') for something running on this machine with nothing
   * leaving it; 'hosted' for anything that sends prompts to somebody else's
   * server, whether or not it happens to need a bearer token to do it. */
  readonly kind?: 'local' | 'hosted';
  /** Sent as `Authorization: Bearer <apiKey>`. A local provider must never
   * set this -- see the "no API key is ever sent to a local provider" test. */
  readonly apiKey?: string;
};

export const LOCAL_PROVIDERS: readonly Provider[] = [
  { name: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', hint: 'start it with `ollama serve`' },
  { name: 'lmstudio', baseUrl: 'http://127.0.0.1:1234/v1', hint: 'start the local server in LM Studio' },
  { name: 'llamacpp', baseUrl: 'http://127.0.0.1:8080/v1', hint: 'start it with `llama-server -m <model.gguf>`' },
];

/**
 * Hosted providers, built from environment variables -- never from a config
 * file, so there is nothing here to accidentally commit with a real key in
 * it. Two independent, unrelated ways to opt in:
 *
 *   VUXIOCODE_API_KEY + VUXIOCODE_BASE_URL   any OpenAI-compatible host that
 *     takes an API key (Groq, OpenAI itself, and others) -- not one of them
 *     hardcoded by name, since the request shape is identical either way and
 *     picking one to special-case would just be a worse version of an env var.
 *
 *   VUXIOCODE_CHATGPT=1   the local proxy started by `npx openai-oauth`,
 *     which authenticates via your own ChatGPT account instead of an API
 *     key and needs none. Unofficial, third-party, Apache-2.0
 *     (github.com/EvanZhouDev/openai-oauth) -- not run or endorsed by
 *     OpenAI for this, and you are responsible for that account's own
 *     terms of use, the same way you are for any API key you set here.
 *
 * Both are opt-in on purpose. A `vuxiocode` run with neither set behaves
 * exactly like before this existed: local providers only, nothing leaves
 * the machine.
 */
export const hostedProvidersFromEnv = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): Provider[] => {
  const providers: Provider[] = [];

  const apiKey = env.VUXIOCODE_API_KEY;
  const baseUrl = env.VUXIOCODE_BASE_URL;
  if (apiKey && baseUrl) {
    providers.push({
      name: env.VUXIOCODE_PROVIDER_NAME || 'hosted',
      baseUrl,
      hint: 'check VUXIOCODE_API_KEY and VUXIOCODE_BASE_URL',
      kind: 'hosted',
      apiKey,
    });
  }

  if (env.VUXIOCODE_CHATGPT) {
    providers.push({
      name: 'chatgpt',
      baseUrl: 'http://127.0.0.1:10531/v1',
      hint: 'run `npx openai-oauth@latest` in another terminal and sign in',
      kind: 'hosted',
    });
  }

  return providers;
};

export type Model = { readonly provider: Provider; readonly id: string };

export type ProbeResult =
  | { readonly provider: Provider; readonly ok: true; readonly models: string[] }
  | { readonly provider: Provider; readonly ok: false; readonly reason: string };

export type Attempt = { provider: string; reason: string };

/** Every provider that was tried and the reason each one failed. */
export class NoProviderError extends Error {
  // Assigned in the body rather than declared as a constructor parameter
  // property: Node runs this file by stripping types, and a parameter property
  // is the rare TypeScript syntax that emits runtime code, so it is rejected
  // outright. Keeping to syntax that erases cleanly is what lets the CLI run
  // straight from source with no build step.
  readonly attempts: readonly Attempt[];

  constructor(attempts: readonly Attempt[]) {
    super(
      `No model provider could be reached.\n${attempts
        .map(({ provider, reason }) => `  - ${provider}: ${reason}`)
        .join('\n')}`,
    );
    this.name = 'NoProviderError';
    this.attempts = attempts;
  }
}

// A provider that accepts the connection but never answers would otherwise
// hang the CLI with no output. Every request here is bounded.
const withTimeout = async (
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

const describe = (error: unknown): string => {
  if (error instanceof Error) {
    // fetch reports a closed port as a bare "fetch failed"; its cause carries
    // the code (ECONNREFUSED) that actually tells you what happened.
    const cause = (error as { cause?: { code?: string } }).cause;
    if (cause?.code === 'ECONNREFUSED') return 'not running';
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'timed out';
    return error.message;
  }
  return String(error);
};

/** `{}` for a local provider; a Bearer header for one that has an apiKey.
 * The one place this decision is made, so probe() and chat() cannot drift. */
const authHeaders = (provider: Provider): Record<string, string> =>
  provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {};

/** Ask one provider which models it has. Never throws. */
export const probe = async (provider: Provider, timeoutMs = 1500): Promise<ProbeResult> => {
  try {
    const response = await withTimeout(
      `${provider.baseUrl}/models`,
      { headers: authHeaders(provider) },
      timeoutMs,
    );
    if (!response.ok) {
      return { provider, ok: false, reason: `HTTP ${response.status}` };
    }
    const body = (await response.json()) as { data?: { id?: string }[] };
    const models = (body.data ?? []).map((entry) => entry.id).filter((id): id is string => !!id);
    if (models.length === 0) {
      return { provider, ok: false, reason: 'reachable but has no models installed' };
    }
    return { provider, ok: true, models };
  } catch (error) {
    return { provider, ok: false, reason: describe(error) };
  }
};

/**
 * Probe every provider at once and return them in preference order.
 *
 * Concurrent rather than sequential: probing three providers one at a time
 * means a provider that is merely slow delays the ones behind it, and startup
 * is the moment a CLI can least afford to feel stuck.
 */
export const detect = async (
  providers: readonly Provider[] = LOCAL_PROVIDERS,
): Promise<ProbeResult[]> => {
  const results = await Promise.all(providers.map((provider) => probe(provider)));
  return results;
};

// Mirrors the OpenAI wire format exactly (rather than a translated shape of
// our own) so a ChatMessage can go straight into JSON.stringify with no
// mapping step, and a tool_calls array read off a response can go straight
// back in on the next turn unchanged.
export type ToolCall = {
  readonly id: string;
  readonly type: 'function';
  readonly function: { readonly name: string; readonly arguments: string };
};

export type ChatMessage =
  | { readonly role: 'system' | 'user'; readonly content: string }
  | { readonly role: 'assistant'; readonly content: string; readonly tool_calls?: readonly ToolCall[] }
  | { readonly role: 'tool'; readonly content: string; readonly tool_call_id: string };

// Deliberately not tools.ts's ToolSchema: providers.ts talks to any
// OpenAI-compatible endpoint and does not need to know what a tool call
// actually does, only how to forward its schema and read back the result.
// Importing tools.ts here would make the transport layer depend on the
// specific tools this one CLI happens to define.
export type ToolSchema = Readonly<Record<string, unknown>>;

/**
 * Send `messages` to the first provider that accepts them.
 *
 * The loop is the point: a provider that is down, has no models, or fails
 * mid-request is skipped and the next one is tried. Only when every provider
 * has failed does this throw, and the error names each attempt -- a silent
 * fallback that hides which backend answered is worse than no fallback,
 * because the reply looks identical either way.
 */
export const chat = async (
  messages: readonly ChatMessage[],
  options: {
    providers?: readonly Provider[];
    model?: string;
    timeoutMs?: number;
    tools?: readonly ToolSchema[];
    onProvider?: (model: Model) => void;
  } = {},
): Promise<{ text: string; toolCalls?: readonly ToolCall[]; model: Model }> => {
  const providers = options.providers ?? LOCAL_PROVIDERS;
  const attempts: { provider: string; reason: string }[] = [];

  for (const provider of providers) {
    const probed = await probe(provider);
    if (!probed.ok) {
      attempts.push({ provider: provider.name, reason: `${probed.reason} (${provider.hint})` });
      continue;
    }

    // An explicitly requested model that this provider does not have is not a
    // failure of the provider -- it is the wrong provider for that model, so
    // move on rather than letting it substitute something else silently.
    const id = options.model ?? probed.models[0];
    if (!probed.models.includes(id)) {
      attempts.push({ provider: provider.name, reason: `does not have model "${id}"` });
      continue;
    }

    const model: Model = { provider, id };
    try {
      const response = await withTimeout(
        `${provider.baseUrl}/chat/completions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders(provider) },
          body: JSON.stringify({
            model: id,
            messages,
            stream: false,
            ...(options.tools ? { tools: options.tools } : {}),
          }),
        },
        options.timeoutMs ?? 120_000,
      );
      if (!response.ok) {
        attempts.push({ provider: provider.name, reason: `HTTP ${response.status}` });
        continue;
      }
      const body = (await response.json()) as {
        choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
      };
      const message = body.choices?.[0]?.message;
      // A tool-calling turn is a valid, successful reply with no text at all
      // -- that used to be indistinguishable from "the provider sent back
      // garbage" and would have been reported as a failed attempt.
      if (!message || (typeof message.content !== 'string' && !message.tool_calls?.length)) {
        attempts.push({ provider: provider.name, reason: 'reply had no message content' });
        continue;
      }
      const text = message.content ?? '';
      options.onProvider?.(model);
      return { text, toolCalls: message.tool_calls, model };
    } catch (error) {
      attempts.push({ provider: provider.name, reason: describe(error) });
    }
  }

  throw new NoProviderError(attempts);
};
