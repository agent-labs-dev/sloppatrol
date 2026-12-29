import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntime, finishTool } from '../index.js';

describe('runtime error causes', () => {
  const dirs: string[] = [];
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'sloppatrol-runtime-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const task = (workdir: string) => ({
    system: '',
    prompt: 'hello',
    workdir,
    maxSteps: 2,
    timeoutMs: 5000,
    tools: [finishTool('Finish.')],
  });

  it.each([
    {
      name: 'sandbox token 401',
      message:
        'Failed to authenticate. API Error: 401 this sandbox token is no longer valid; reload SANDBOX_AUTH_TOKEN from ~/.nebula-env or restart the device.',
      cause: 'auth',
    },
    { name: 'claude login prompt', message: 'Invalid API key · Please run /login', cause: 'auth' },
    { name: 'codex 401 unauthorized', message: 'unexpected status 401 Unauthorized', cause: 'auth' },
    {
      name: 'anthropic authentication_error',
      message: 'API Error: 401 {"error":{"type":"authentication_error"}}',
      cause: 'auth',
    },
    {
      name: 'prompt too long containing 401 digits',
      message: 'API Error: 400 prompt is too long: 210401 tokens > 200000 maximum',
      cause: 'agent',
    },
    {
      name: '400 with 401 tokens',
      message: 'API Error: 400 prompt is too long: 401 tokens over limit',
      cause: 'agent',
    },
    { name: 'syntax error on line 401', message: 'Syntax error at line 401', cause: 'agent' },
    { name: 'rate limit', message: 'API Error: 429 rate_limit_error', cause: 'agent' },
  ] as const)('classifies CLI error ($name) as $cause', async ({ message, cause }) => {
    const payload = JSON.stringify({ result: message, is_error: true, total_cost_usd: 0 });
    const command = `printf '%s\\n' '${payload.replaceAll("'", "'\\''")}'; exit 1`;
    const runtime = createRuntime({ runtime: 'cli', command, label: 'scripted' });

    const outcome = await runtime.run(task(tempDir()), () => {});

    expect(outcome).toMatchObject({ stop: 'error', cause, finished: false });
    if (outcome.stop === 'error') {
      expect(outcome.error).not.toContain('CLI exited');
    }
  });

  it.each([
    {
      name: 'codex JSON events (401, exit 1)',
      events: [
        { type: 'thread.started', thread_id: 'test-thread' },
        { type: 'error', message: 'unexpected status 401 Unauthorized: invalid access token' },
        { type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized: invalid access token' } },
      ],
      exitCode: 1,
      cause: 'auth',
    },
    {
      name: 'opencode JSON events (401, exit 0)',
      events: [
        {
          type: 'error',
          error: {
            name: 'APIError',
            data: { message: 'Unauthorized', statusCode: 401, isRetryable: false },
          },
        },
      ],
      exitCode: 0,
      cause: 'auth',
    },
    {
      name: 'opencode JSON events (400 prompt too long, exit 0)',
      events: [
        {
          type: 'error',
          error: {
            name: 'APIError',
            data: { message: 'prompt is too long', statusCode: 400, isRetryable: false },
          },
        },
      ],
      exitCode: 0,
      cause: 'agent',
    },
  ] as const)(
    'classifies structured CLI stdout error events ($name) as $cause',
    async ({ events, exitCode, cause }) => {
      const output = events.map((event) => JSON.stringify(event)).join('\n');
      const command = `printf '%s\\n' '${output.replaceAll("'", "'\\''")}'; exit ${exitCode}`;
      const runtime = createRuntime({ runtime: 'cli', command, label: 'scripted' });

      const outcome = await runtime.run(task(tempDir()), () => {});

      expect(outcome).toMatchObject({ stop: 'error', cause, finished: false });
      if (outcome.stop === 'error') {
        expect(outcome.error).not.toContain('CLI exited');
      }
    },
  );

  it('classifies HTTP 401 as auth and HTTP 403/400 as agent in ModelRuntime', async () => {
    let status = 401;
    const server = createServer((_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `status ${status}` }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const prevKey = process.env.SLOPPATROL_MODEL_API_KEY;
    process.env.SLOPPATROL_MODEL_API_KEY = 'test-key';
    try {
      const runtime = createRuntime({
        runtime: 'model',
        via: 'custom',
        model: 'test-model',
        endpoint: `http://127.0.0.1:${port}`,
      });
      const dir = tempDir();

      status = 401;
      expect(await runtime.run(task(dir), () => {})).toMatchObject({ stop: 'error', cause: 'auth', finished: false });

      status = 403;
      expect(await runtime.run(task(dir), () => {})).toMatchObject({ stop: 'error', cause: 'agent', finished: false });

      status = 400;
      expect(await runtime.run(task(dir), () => {})).toMatchObject({ stop: 'error', cause: 'agent', finished: false });
    } finally {
      if (prevKey === undefined) delete process.env.SLOPPATROL_MODEL_API_KEY;
      else process.env.SLOPPATROL_MODEL_API_KEY = prevKey;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
