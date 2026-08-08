#!/usr/bin/env node
// VUXIOCODE - a coding assistant that runs against whatever model you have.
//
// Runs straight from TypeScript source. Node strips the types on the way in,
// so there is no build step, no bundler and no dist/ to keep in sync.

import { createInterface } from 'node:readline/promises';
import { stdin, stdout, argv, exit } from 'node:process';
import {
  chat,
  detect,
  LOCAL_PROVIDERS,
  hostedProvidersFromEnv,
  NoProviderError,
  type ChatMessage,
  type Provider,
  type ToolCall,
} from './providers.ts';
import { TOOLS, runTool } from './tools.ts';

// Local providers are always tried; hosted ones only exist here at all if the
// user opted in via an env var (see hostedProvidersFromEnv). Computed once so
// every function below sees the same list instead of re-reading env vars.
const PROVIDERS: readonly Provider[] = [...LOCAL_PROVIDERS, ...hostedProvidersFromEnv()];
const HOSTED = PROVIDERS.filter((provider) => provider.kind === 'hosted');

// Printed once per run, not buried in --help, because "your prompts are
// leaving this machine" is not something to bury behind a flag nobody reads.
const warnIfHosted = (): void => {
  if (HOSTED.length === 0) return;
  console.log(
    `\n  Hosted provider(s) enabled: ${HOSTED.map((p) => p.name).join(', ')}. Prompts sent\n` +
      `  through them leave this machine and go to that provider's server. You are\n` +
      `  responsible for complying with that provider's own terms of use -- VUXIOCODE\n` +
      `  stores or forwards nothing beyond what reaches the endpoint you configured.\n`,
  );
};

const SYSTEM_PROMPT = `You are VUXIOCODE, a terminal coding assistant.
Answer in the language the user writes in. Be direct and technical; skip
preamble. Write code only when asked, and when you do, make it complete and
runnable. Point at the root cause of an error rather than its symptom. If a
question is ambiguous, ask rather than assume.

You have tools: read_file, write_file, list_dir, run_command. Use them
instead of guessing at a file's contents or telling the user to run a
command themselves -- read the file, run the command, and act on the real
result. Current directory: ${process.cwd()}.`;

// A model that keeps calling tools forever (its own bug, or a bad local
// model's tool-calling being unreliable) needs a hard stop -- there is no
// human confirming each round the way there would be watching it happen.
const MAX_TOOL_ROUNDS = 10;

const doctor = async (): Promise<number> => {
  warnIfHosted();
  const results = await detect(PROVIDERS);
  console.log('\n  Model providers\n  ' + '-'.repeat(52));
  for (const result of results) {
    if (result.ok) {
      console.log(`  [ok]      ${result.provider.name.padEnd(10)} ${result.models.length} model(s)`);
      for (const model of result.models) console.log(`              ${model}`);
    } else {
      console.log(`  [--]      ${result.provider.name.padEnd(10)} ${result.reason}`);
      console.log(`              ${result.provider.hint}`);
    }
  }
  const usable = results.filter((result) => result.ok).length;
  console.log('  ' + '-'.repeat(52));
  console.log(`  ${usable} of ${results.length} usable\n`);
  // A non-zero exit makes this usable as a check in a script, not just as
  // something a human reads.
  return usable > 0 ? 0 : 1;
};

const reportFailure = (error: unknown): void => {
  if (error instanceof NoProviderError) {
    console.error(`\n  ${error.message}\n`);
    return;
  }
  console.error(`\n  ${error instanceof Error ? error.message : String(error)}\n`);
};

// Args arrive as a JSON string straight from the model -- may not even parse
// if it emitted something malformed, which is the model's mistake to see,
// not a reason to crash the turn.
const previewArgs = (call: ToolCall): string => {
  try {
    return JSON.stringify(JSON.parse(call.function.arguments));
  } catch {
    return call.function.arguments;
  }
};

const runToolCalls = async (calls: readonly ToolCall[]): Promise<ChatMessage[]> => {
  const results: ChatMessage[] = [];
  for (const call of calls) {
    console.log(`  [tool] ${call.function.name}(${previewArgs(call)})`);
    let parsedArgs: unknown = {};
    try {
      parsedArgs = JSON.parse(call.function.arguments);
    } catch {
      results.push({ role: 'tool', tool_call_id: call.id, content: 'error: the tool call arguments were not valid JSON' });
      continue;
    }
    const result = await runTool(call.function.name, parsedArgs);
    results.push({ role: 'tool', tool_call_id: call.id, content: result });
  }
  return results;
};

const ask = async (messages: ChatMessage[], model?: string): Promise<boolean> => {
  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const reply = await chat(messages, { model, providers: PROVIDERS, tools: TOOLS });

      if (reply.toolCalls?.length) {
        messages.push({ role: 'assistant', content: reply.text, tool_calls: reply.toolCalls });
        messages.push(...(await runToolCalls(reply.toolCalls)));
        continue;
      }

      // Reasoning models emit their scratchpad in <think> blocks. It is useful
      // when debugging a prompt and noise the rest of the time, so it is
      // dropped here rather than hidden behind a flag nobody discovers.
      const text = reply.text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      console.log(`\n${text}\n`);
      console.log(`  -- ${reply.model.provider.name}/${reply.model.id}\n`);
      messages.push({ role: 'assistant', content: reply.text });
      return true;
    }
    console.error(`\n  Stopped after ${MAX_TOOL_ROUNDS} tool calls in a row without a final answer.\n`);
    return false;
  } catch (error) {
    reportFailure(error);
    return false;
  }
};

const repl = async (model?: string): Promise<number> => {
  warnIfHosted();
  const results = await detect(PROVIDERS);
  const ready = results.filter((result) => result.ok);
  if (ready.length === 0) {
    console.error('\n  No model provider is running. Try `vuxiocode doctor` to see why.\n');
    return 1;
  }
  console.log(`\n  VUXIOCODE -- ${ready.map((result) => result.provider.name).join(', ')} ready`);
  console.log('  Ctrl-C or "exit" to quit.\n');

  const messages: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }];
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    for (;;) {
      const line = (await rl.question('> ')).trim();
      if (line === '') continue;
      if (line === 'exit' || line === 'quit') break;
      messages.push({ role: 'user', content: line });
      // A failed turn drops the question that caused it, so the next one is
      // not sent with a dangling user message the model never answered.
      if (!(await ask(messages, model))) messages.pop();
    }
  } catch (error) {
    // Ctrl-C closes the stream, which rejects the pending question(). That is
    // a normal way to leave a REPL, not an error worth a stack trace.
    if ((error as { code?: string })?.code !== 'ABORT_ERR') reportFailure(error);
  } finally {
    rl.close();
  }
  return 0;
};

const main = async (): Promise<number> => {
  const args = argv.slice(2);
  const modelIndex = args.findIndex((arg) => arg === '--model' || arg === '-m');
  const model = modelIndex >= 0 ? args[modelIndex + 1] : undefined;
  if (modelIndex >= 0 && !model) {
    console.error('  --model needs a model id, e.g. --model qwen3:8b');
    return 2;
  }
  const rest = modelIndex >= 0 ? [...args.slice(0, modelIndex), ...args.slice(modelIndex + 2)] : args;

  if (rest[0] === 'doctor') return doctor();
  if (rest[0] === '--help' || rest[0] === '-h') {
    console.log(`
  vuxiocode                 start an interactive session
  vuxiocode "<prompt>"      ask one question and exit
  vuxiocode doctor          show which model providers are usable
  vuxiocode --model <id>    pick a model instead of the first available

  Providers are tried in order (${PROVIDERS.map((p) => p.name).join(', ')}); the
  first one that answers is used. Local providers (${LOCAL_PROVIDERS.map((p) => p.name).join(', ')})
  need nothing configured. Hosted providers are opt-in via an env var --
  see the README's "Hosted providers" section.

  The model can read files, write files, list directories, and run shell
  commands in this directory -- each call is printed as it happens. See
  the README's "Tools" section for what that does and does not sandbox.
`);
    return 0;
  }

  if (rest.length > 0) {
    warnIfHosted();
    const ok = await ask(
      [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: rest.join(' ') }],
      model,
    );
    return ok ? 0 : 1;
  }
  return repl(model);
};

exit(await main());
