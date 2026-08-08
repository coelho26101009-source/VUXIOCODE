// The tools a model can call: read a file, write a file, list a directory,
// run a shell command. File tools cannot leave the current working directory
// tree -- see resolveInCwd for why. run_command has no such fence (a shell
// command can `cd` anywhere, `rm` anywhere -- there is no path argument to
// fence in the first place), only a timeout, an output cap, and running with
// this directory as its cwd. That is real exposure, not a sandbox; it exists
// because it was asked for with that understanding, not because it is safe
// against a hostile or badly hallucinating model.

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { cwd as processCwd } from 'node:process';
import { spawn } from 'node:child_process';

export type ToolSchema = {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: {
      readonly type: 'object';
      readonly properties: Record<string, { type: string; description: string }>;
      readonly required: readonly string[];
    };
  };
};

export const TOOLS: readonly ToolSchema[] = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file and return its contents.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Path relative to the current directory' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        'Write text to a file, creating it (and any missing parent directories) or overwriting it if it already exists.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to the current directory' },
          content: { type: 'string', description: 'The full file content to write' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List the files and subdirectories directly inside a directory.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Path relative to the current directory. Use "." for the current directory.' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        'Run a shell command in the current directory and return its combined stdout/stderr and exit code. Times out after 30 seconds.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string', description: 'The full shell command line to run' } },
        required: ['command'],
      },
    },
  },
];

/**
 * Resolves `path` against the current working directory and refuses
 * anything that would land outside it -- an absolute path, or a `..` that
 * climbs back out. This is the entire safety boundary these tools have: a
 * model asked to "read the config" cannot be redirected into reading
 * `~/.ssh/id_rsa` by a path it was fed or hallucinated.
 *
 * relative() is what catches the climb-out case in a way string-prefix
 * checking would not: on Windows, backslash-vs-forward-slash makes a naive
 * `startsWith` unreliable, and relative() normalises both onto one path
 * model before the check.
 */
const resolveInCwd = (path: string): string => {
  if (isAbsolute(path)) {
    throw new Error(`refusing an absolute path: ${path}`);
  }
  const root = processCwd();
  const resolved = resolve(root, path);
  const rel = relative(root, resolved);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`refusing a path outside the current directory: ${path}`);
  }
  return resolved;
};

export const readFileTool = async (path: string): Promise<string> => {
  const full = resolveInCwd(path);
  return readFile(full, 'utf8');
};

export const writeFileTool = async (path: string, content: string): Promise<string> => {
  const full = resolveInCwd(path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
  return `wrote ${content.length} bytes to ${path}`;
};

export const listDirTool = async (path: string): Promise<string> => {
  const full = resolveInCwd(path);
  const entries = await readdir(full, { withFileTypes: true });
  if (entries.length === 0) return '(empty)';
  return entries
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort()
    .join('\n');
};

const COMMAND_TIMEOUT_MS = 30_000;
const OUTPUT_CAP_BYTES = 100_000;

/** SIGKILL on timeout, not SIGTERM: a command already unresponsive enough to
 * need killing is not a good bet to also handle SIGTERM cleanly, and this
 * tool has one caller (the model) that cannot confirm a second time. Note
 * this kills the shell VUXIOCODE spawned, not necessarily every descendant
 * it started -- a command that backgrounds a grandchild can outlive it. */
export const runCommandTool = (command: string): Promise<string> =>
  new Promise((resolvePromise) => {
    const child = spawn(command, {
      cwd: processCwd(),
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    let truncated = false;
    const append = (chunk: Buffer) => {
      if (truncated) return;
      output += chunk.toString('utf8');
      if (output.length > OUTPUT_CAP_BYTES) {
        output = output.slice(0, OUTPUT_CAP_BYTES) + '\n...output truncated...';
        truncated = true;
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, COMMAND_TIMEOUT_MS);

    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolvePromise(`error: command timed out after ${COMMAND_TIMEOUT_MS / 1000}s\n${output}`);
        return;
      }
      resolvePromise(`exit code: ${code ?? 'unknown'}\n${output}`);
    });

    child.on('error', (error) => {
      clearTimeout(timer);
      resolvePromise(`error: ${error.message}`);
    });
  });

/** Runs one tool call by name. Never throws -- a bad path or a missing file
 * becomes an error string handed back to the model, the same way a real
 * shell command handles its own failures, so the model can react to it
 * instead of the whole turn aborting. */
export const runTool = async (name: string, args: unknown): Promise<string> => {
  try {
    const a = args as Record<string, unknown>;
    switch (name) {
      case 'read_file':
        return await readFileTool(String(a.path));
      case 'write_file':
        return await writeFileTool(String(a.path), String(a.content));
      case 'list_dir':
        return await listDirTool(String(a.path));
      case 'run_command':
        return await runCommandTool(String(a.command));
      default:
        return `error: unknown tool "${name}"`;
    }
  } catch (error) {
    return `error: ${error instanceof Error ? error.message : String(error)}`;
  }
};
