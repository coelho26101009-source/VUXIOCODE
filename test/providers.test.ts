import assert from 'node:assert/strict';
import test from 'node:test';
import { chat, probe, NoProviderError, type Provider } from '../src/providers.ts';

const provider = (name: string, port: number): Provider => ({
  name,
  baseUrl: `http://127.0.0.1:${port}/v1`,
  hint: `start ${name}`,
});

// Stubs global fetch and records every request, so these tests never depend on
// a model actually running -- they must pass in CI, where none is.
const withFetch = async (
  handler: (url: string, init: RequestInit | undefined) => unknown,
  run: () => Promise<void>,
): Promise<{ url: string; init: RequestInit | undefined }[]> => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const result = handler(String(url), init);
    if (result instanceof Error) throw result;
    return result as Response;
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = real;
  }
  return calls;
};

const ok = (body: unknown): Response =>
  ({ ok: true, status: 200, json: async () => body }) as Response;

const models = (...ids: string[]) => ok({ data: ids.map((id) => ({ id })) });
const reply = (content: string) => ok({ choices: [{ message: { content } }] });

// fetch surfaces a closed port this way; the code reads .cause.code to turn it
// into "not running" rather than the unhelpful bare message.
const refused = () => Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });

test('a closed port is reported as "not running", not as a raw fetch error', async () => {
  await withFetch(
    () => refused(),
    async () => {
      const result = await probe(provider('lmstudio', 1234));
      assert.equal(result.ok, false);
      assert.equal(result.ok === false && result.reason, 'not running');
    },
  );
});

test('a provider that is up but has no models is not treated as usable', async () => {
  await withFetch(
    () => ok({ data: [] }),
    async () => {
      const result = await probe(provider('ollama', 11434));
      assert.equal(result.ok, false);
      // Picking a provider with nothing installed would fail later, at the
      // point of asking, with a far more confusing message.
      assert.match(result.ok === false ? result.reason : '', /no models/);
    },
  );
});

test('a dead provider is skipped and the next one answers', async () => {
  const dead = provider('lmstudio', 1234);
  const live = provider('ollama', 11434);

  const calls = await withFetch(
    (url) => {
      if (url.includes(':1234')) return refused();
      if (url.endsWith('/models')) return models('qwen3:8b');
      return reply('hello');
    },
    async () => {
      const result = await chat([{ role: 'user', content: 'hi' }], { providers: [dead, live] });
      assert.equal(result.text, 'hello');
      assert.equal(result.model.provider.name, 'ollama');
    },
  );

  assert.ok(calls.some((call) => call.url.includes(':1234')), 'the dead provider should be tried first');
  assert.ok(calls.some((call) => call.url.includes('/chat/completions')), 'the live provider should be asked');
});

test('an explicitly requested model is never silently swapped for another', async () => {
  const live = provider('ollama', 11434);
  await withFetch(
    (url) => (url.endsWith('/models') ? models('qwen3:8b') : reply('should not be reached')),
    async () => {
      // Answering with a different model than the one asked for would look
      // like success while quietly changing the result.
      await assert.rejects(
        () => chat([{ role: 'user', content: 'hi' }], { providers: [live], model: 'gpt-oss:20b' }),
        (error: unknown) => error instanceof NoProviderError
          && /does not have model "gpt-oss:20b"/.test(error.message),
      );
    },
  );
});

test('when every provider fails, the error names each one and why', async () => {
  await withFetch(
    () => refused(),
    async () => {
      await assert.rejects(
        () => chat([{ role: 'user', content: 'hi' }], {
          providers: [provider('lmstudio', 1234), provider('llamacpp', 8080)],
        }),
        (error: unknown) => {
          assert.ok(error instanceof NoProviderError);
          assert.equal(error.attempts.length, 2);
          // A fallback that hides which backend failed is worse than none:
          // the reply reads identically either way.
          assert.match(error.message, /lmstudio/);
          assert.match(error.message, /llamacpp/);
          return true;
        },
      );
    },
  );
});

test('an HTTP error mid-request falls through instead of aborting the run', async () => {
  const first = provider('lmstudio', 1234);
  const second = provider('ollama', 11434);
  await withFetch(
    (url) => {
      if (url.endsWith('/models')) return models('qwen3:8b');
      // The first provider accepts the connection and lists models, then fails
      // on the actual request -- a case a probe alone cannot catch.
      if (url.includes(':1234')) return { ok: false, status: 500 } as Response;
      return reply('recovered');
    },
    async () => {
      const result = await chat([{ role: 'user', content: 'hi' }], { providers: [first, second] });
      assert.equal(result.text, 'recovered');
      assert.equal(result.model.provider.name, 'ollama');
    },
  );
});

test('no API key is ever sent to a local provider', async () => {
  const live = provider('ollama', 11434);
  const calls = await withFetch(
    (url) => (url.endsWith('/models') ? models('qwen3:8b') : reply('hi')),
    async () => {
      await chat([{ role: 'user', content: 'hi' }], { providers: [live] });
    },
  );
  for (const call of calls) {
    const headers = (call.init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers.Authorization, undefined, 'a local provider needs no credential');
  }
});
