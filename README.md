# VUXIOCODE

A terminal coding assistant that runs against whatever model you already have.

It tries each provider in turn and uses the first that answers. A provider that
is not running, has no models installed, or fails mid-request is skipped rather
than ending the session — and when every one of them fails, it says so, naming
each attempt and why.

```
$ vuxiocode doctor

  Model providers
  ----------------------------------------------------
  [ok]      ollama     3 model(s)
              gpt-oss:20b
              qwen3:8b
  [--]      lmstudio   not running
              start the local server in LM Studio
  [--]      llamacpp   not running
              start it with `llama-server -m <model.gguf>`
  ----------------------------------------------------
  1 of 3 usable
```

## Why local first

On a default run, nothing here reads a credential. Local providers do not
need one, so there is nothing on the machine to leak, forward, or
accidentally commit, and your code and your prompts stay on your machine.
That stays true unless you deliberately opt into a hosted provider (below) —
it is never on by default, and every run using one says so out loud.

## Requirements

Node **22.18.0** or newer, and at least one model provider.

22.18 is not arbitrary: it is the version where Node began running TypeScript
directly by stripping types, with no flag. That is what lets VUXIOCODE run from
source with no build step, no bundler, and no `dist/` to fall out of sync.

Any one of these is enough:

| Provider | Default port | Start it with |
|---|---|---|
| [Ollama](https://ollama.com) | 11434 | `ollama serve`, then `ollama pull qwen3:8b` |
| [LM Studio](https://lmstudio.ai) | 1234 | start the local server from its UI |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | 8080 | `llama-server -m <model.gguf>` |

All three expose an OpenAI-compatible `/v1` endpoint, which is why they share
one client here instead of three that would need keeping in sync.

## Hosted providers (opt-in, bring your own)

Local providers are always tried, automatically, with no setup beyond
installing one. Hosted providers are the opposite on every point: they exist
only if you set an environment variable, they need something to authenticate
you (an API key, or an already-running local proxy), and every run using one
prints a reminder that your prompts are leaving this machine.

**Any OpenAI-compatible API-key host** — Groq, OpenAI itself, or anything
else that speaks the same `/v1/chat/completions` shape:

```bash
export VUXIOCODE_API_KEY=sk-...
export VUXIOCODE_BASE_URL=https://api.groq.com/openai/v1
export VUXIOCODE_PROVIDER_NAME=groq   # optional, cosmetic only
vuxiocode
```

**Your own ChatGPT account**, via [openai-oauth](https://github.com/EvanZhouDev/openai-oauth)
(unofficial, third-party, Apache-2.0 — not run or endorsed by OpenAI for
this):

```bash
npx openai-oauth@latest        # in one terminal; sign in when it asks
VUXIOCODE_CHATGPT=1 vuxiocode  # in another
```

**Neither of these is VUXIOCODE's to be responsible for.** You are supplying
your own credentials to a service you chose, and you are the one bound by
that service's terms of use — an API key's, or in the ChatGPT case, the
account's own terms and whatever risk an unofficial OAuth bridge carries.
VUXIOCODE does not store, log, or transmit either one anywhere except
straight to the base URL you configured, and reads them fresh from the
environment on every run rather than writing them to a file.

## Use

```bash
git clone https://github.com/coelho26101009-source/VUXIOCODE.git
cd VUXIOCODE

node src/cli.ts doctor                 # what can I actually use?
node src/cli.ts "explain this error"   # ask once and exit
node src/cli.ts                        # interactive session
node src/cli.ts --model qwen3:8b       # pick a model instead of the first
```

There is no `npm install` step. VUXIOCODE has no dependencies.

## How the fallback behaves

The loop is the point, so it is worth being precise about what it does:

- **Provider not running** — skipped, with the reason and how to start it.
- **Running but no models installed** — skipped. Choosing it would fail later,
  at the point of asking, with a much more confusing message.
- **Fails partway through a request** — skipped, and the next provider is
  tried. A provider can list its models and still fail on the real request, so
  probing alone is not enough to rule it out.
- **You asked for a model this provider does not have** — skipped rather than
  answered with a different model. Silently substituting one looks like
  success while quietly changing the result.
- **Everything failed** — raises `NoProviderError`, listing every provider
  tried and why each failed. A fallback that hides which backend answered is
  worse than no fallback, because the reply reads identically either way.

## Development

```bash
node --test
```

The tests stub `fetch`, so they pass with no model provider running — including
in CI, where there is none. They cover each branch above, plus the hosted-vs-
local boundary: no `Authorization` header is ever sent to a local provider, a
provider with an `apiKey` sends it as a Bearer header on both the probe and
the real request, and `hostedProvidersFromEnv` is checked directly for each
opt-in var, including that setting only one of `VUXIOCODE_API_KEY` /
`VUXIOCODE_BASE_URL` configures nothing.

## License

[GPL-3.0-or-later](LICENSE).

This is deliberate and worth understanding before contributing. VUXIOCODE is
GPL, so it can borrow from GPL projects — but the reverse does not hold, and
code cannot move from here into an MIT-licensed project such as
[VUXIO-AI](https://github.com/coelho26101009-source/VUXIO-AI). MIT code can
come *in*; GPL code cannot go *out*. Keep that direction in mind when sharing
logic between the two.
