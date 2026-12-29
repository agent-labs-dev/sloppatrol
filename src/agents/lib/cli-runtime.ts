import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoleRuntime } from '../../config/index.js';
import { stopGroup, track } from '../../processes/index.js';
import { serveTools } from './mcp-server.js';
import type { ErrorCause, EventSink, RoleOutcome, RoleTask, Runtime } from './types.js';

type CliUse = Extract<RoleRuntime, { runtime: 'cli' }>;

/**
 * Matches authentication failures reported by local agent CLIs (Claude Code,
 * Codex, OpenCode) without matching per-prompt API errors such as HTTP 400
 * prompt-too-long messages or incidental numbers.
 */
const AUTH_ERROR = new RegExp(
  [
    String.raw`(?:^|\b(?:api\s+error|http|status(?:\s+code)?|error)[\s:]+)401\b`,
    String.raw`\b401\s+(?:unauthorized|unauthenticated|authentication)`,
    String.raw`\bfailed\s+to\s+authenticate\b`,
    String.raw`\bauthentication[_\s-]+(?:error|failed)\b`,
    String.raw`\b(?:unauthorized|unauthenticated)\b`,
    String.raw`\b(?:invalid|incorrect|expired|revoked)\s+(?:api[\s_-]?key|x-api-key|(?:oauth|bearer|access|refresh|sandbox|auth(?:entication)?)\s+token)\b`,
    String.raw`\binvalid_api_key\b`,
    String.raw`\btoken[_\s-]+(?:expired|has\s+expired|is\s+expired|is\s+no\s+longer\s+valid)\b`,
    String.raw`\b(?:not\s+logged\s+in|please\s+run\s+\/login)\b`,
  ].join('|'),
  'i',
);

function classifyCliError(error: string): ErrorCause {
  return AUTH_ERROR.test(error) ? 'auth' : 'agent';
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** One line of output as feed text: a JSON event becomes its message, or nothing. */
function displayLine(line: string): string {
  if (!line.trimStart().startsWith('{')) return line;
  try {
    const event = JSON.parse(line) as {
      type?: string;
      item?: { type?: string; text?: string };
      part?: { type?: string; text?: string };
    };
    if (event.type === 'item.completed' && typeof event.item?.text === 'string') return event.item.text;
    if (event.type === 'text' && typeof event.part?.text === 'string') return event.part.text;
    return '';
  } catch {
    return line;
  }
}

/** Extract an error message from a single JSON stdout event (Claude stream-json, Codex, OpenCode). */
function extractJsonError(line: string): string | undefined {
  if (!line.trimStart().startsWith('{')) return undefined;
  try {
    const event = JSON.parse(line) as {
      type?: unknown;
      message?: unknown;
      error?: unknown;
      result?: unknown;
      is_error?: unknown;
    };
    if (event.is_error === true && typeof event.result === 'string' && event.result.trim()) {
      return event.result.trim();
    }
    if (event.type !== 'error' && event.type !== 'turn.failed') return undefined;
    const parts: string[] = [];
    if (typeof event.message === 'string' && event.message.trim()) parts.push(event.message.trim());
    if (typeof event.error === 'string' && event.error.trim()) {
      parts.push(event.error.trim());
    } else if (event.error && typeof event.error === 'object') {
      const err = event.error as {
        name?: unknown;
        message?: unknown;
        statusCode?: unknown;
        status?: unknown;
        data?: { message?: unknown; statusCode?: unknown; status?: unknown };
      };
      const status =
        typeof err.statusCode === 'number'
          ? err.statusCode
          : typeof err.status === 'number'
            ? err.status
            : typeof err.data?.statusCode === 'number'
              ? err.data.statusCode
              : typeof err.data?.status === 'number'
                ? err.data.status
                : undefined;
      const msg =
        typeof err.message === 'string' && err.message.trim()
          ? err.message.trim()
          : typeof err.data?.message === 'string' && err.data.message.trim()
            ? err.data.message.trim()
            : undefined;
      const prefix = typeof err.name === 'string' && err.name.trim() ? `${err.name.trim()}: ` : '';
      if (status !== undefined && msg) parts.push(`${prefix}status ${status} ${msg}`);
      else if (status !== undefined) parts.push(`${prefix}status ${status}`);
      else if (msg) parts.push(`${prefix}${msg}`);
    }
    return parts.length > 0 ? parts.join(' — ') : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a CLI printed. `claude -p --output-format json` prints one object with
 * the result and its cost; `codex exec --json` and `opencode run --format
 * json` print one event per line.
 */
function parseCliOutput(stdout: string): { text: string; costUsd: number; error?: string; fatal?: boolean } {
  const trimmed = stdout.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const claude = JSON.parse(trimmed) as { result?: unknown; total_cost_usd?: unknown; is_error?: unknown };
      if (typeof claude.result === 'string') {
        return {
          text: claude.result,
          costUsd: typeof claude.total_cost_usd === 'number' ? claude.total_cost_usd : 0,
          ...(claude.is_error === true ? { error: claude.result, fatal: true } : {}),
        };
      }
    } catch {
      /* not one object: read it line by line */
    }
  }
  const lines = trimmed ? trimmed.split('\n') : [];
  const text = lines.map(displayLine).filter(Boolean).join('\n');
  const errors = [...new Set(lines.map(extractJsonError).filter((value): value is string => value !== undefined))];
  return { text, costUsd: 0, ...(errors.length > 0 ? { error: errors.join('\n') } : {}) };
}

/**
 * A local agent CLI (claude, codex, opencode, or any command) runs the role.
 * It gets the prompt on stdin and in `{prompt}`, and the role's tools over a
 * local MCP server in `{mcp}` / `{mcpUrl}`.
 */
export class CliRuntime implements Runtime {
  readonly label: string;

  constructor(private readonly use: CliUse) {
    this.label = `cli:${use.label}`;
  }

  async run(task: RoleTask, emit: EventSink): Promise<RoleOutcome> {
    const temp = await mkdtemp(join(tmpdir(), 'sloppatrol-agent-'));
    let summary = '';
    let finished = false;
    let steps = 0;
    const mcp = await serveTools(task.tools, {
      maxCalls: task.maxSteps,
      onStart(name, input) {
        emit({ kind: 'tool-call', summary: `Called ${name}.`, tool: name, input });
      },
      onCall(name, _input, result, ms) {
        steps++;
        emit({
          kind: 'tool-result',
          summary: result.summary ?? `${name}: ${result.text.split('\n')[0]?.slice(0, 160) ?? ''}`,
          tool: name,
          output: result.text.slice(0, 2000),
          durationMs: ms,
        });
        if (result.done) {
          summary = result.text;
          finished = true;
        }
      },
    });
    try {
      const prompt = `${task.system}\n\n${task.prompt}`;
      const promptFile = join(temp, 'prompt.md');
      const mcpFile = join(temp, 'mcp.json');
      await writeFile(promptFile, prompt);
      await writeFile(mcpFile, JSON.stringify({ mcpServers: { sloppatrol: { type: 'http', url: mcp.url } } }));
      const values: Record<string, string> = {
        prompt: promptFile,
        mcp: mcpFile,
        mcpUrl: mcp.url,
        workdir: task.workdir,
      };
      const command = (this.use.command ?? '').replace(/\{(prompt|mcp|mcpUrl|workdir)\}/g, (_, name: string) =>
        quote(values[name]!),
      );
      const child = spawn('/bin/sh', ['-c', command], {
        cwd: task.workdir,
        // run_checks runs for minutes; Claude Code's default MCP tool
        // timeout abandons it and the agent calls it again over the first.
        env: { MCP_TOOL_TIMEOUT: String(task.timeoutMs), ...process.env },
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      track(child);
      child.stdin.on('error', () => undefined);
      child.stdin.end(prompt);
      let stdout = '';
      let stderr = '';
      let partial = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        const lines = (partial + chunk.toString()).split('\n');
        partial = lines.pop() ?? '';
        const text = lines.map(displayLine).filter(Boolean).join('\n').trim();
        if (text) emit({ kind: 'thought', summary: text.slice(-300) });
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        stopGroup(child);
      }, task.timeoutMs);
      const code = await new Promise<number | null>((done, reject) => {
        child.once('error', reject);
        child.once('exit', done);
      }).finally(() => clearTimeout(timer));
      const parsed = parseCliOutput(stdout);
      if (parsed.text) emit({ kind: 'thought', summary: parsed.text.slice(-300), costUsd: parsed.costUsd });
      const base = { steps, costUsd: parsed.costUsd, summary: summary || parsed.text, finished };
      if (timedOut) return { ...base, stop: 'timeout' };
      if (code !== 0 || (parsed.error && (!finished || parsed.fatal))) {
        const error = parsed.error || stderr.trim().split('\n').slice(-20).join('\n') || `CLI exited ${code}`;
        return {
          ...base,
          stop: 'error',
          cause: classifyCliError(error),
          error,
        };
      }
      if (!finished && task.tools.some((tool) => tool.name === 'finish')) {
        return {
          ...base,
          stop: 'error',
          cause: 'agent',
          error: 'CLI exited without completing the finish tool. Check tool approvals and agent output.',
        };
      }
      return { ...base, stop: 'done' };
    } finally {
      await mcp.close();
      await rm(temp, { recursive: true, force: true });
    }
  }
}
