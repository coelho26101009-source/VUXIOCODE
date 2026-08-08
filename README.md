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

Nothing here reads an API key. Local providers do not need one, so on a normal
run there is no credential on the machine to leak, forward, or accidentally
commit. Your code and your prompts stay on your machine.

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
in CI, where there is none. They cover each branch above, plus one asserting no
`Authorization` header is ever sent to a local provider.

## License

[GPL-3.0-or-later](LICENSE).

This is deliberate and worth understanding before contributing. VUXIOCODE is
GPL, so it can borrow from GPL projects — but the reverse does not hold, and
code cannot move from here into an MIT-licensed project such as
[VUXIO-AI](https://github.com/coelho26101009-source/VUXIO-AI). MIT code can
come *in*; GPL code cannot go *out*. Keep that direction in mind when sharing
logic between the two.
