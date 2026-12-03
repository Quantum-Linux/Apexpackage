/**
 * workers/build-worker.js — isolated build worker process.
 *
 * Spawned with `child_process.fork` by build-engine/engine.js so that no build
 * ever runs inside the API server process. The worker:
 *   - receives a single start message with build parameters,
 *   - streams progress + log lines back over IPC,
 *   - writes the artifact and returns metadata,
 *   - exits when done (the engine enforces the timeout).
 */
import { runBuildPipeline } from '../build-engine/pipeline.js';

/** @param {any} message */
function send(message) {
  if (process.send) process.send(message);
}

process.on('message', async (message) => {
  if (!message || message.type !== 'start') return;
  const payload = message.payload;
  /** @type {string[]} */
  const logs = [];

  try {
    const result = await runBuildPipeline({
      ...payload,
      onProgress: (state, detail) => send({ type: 'progress', state, detail }),
      log: (line) => {
        logs.push(line);
        send({ type: 'log', line });
      },
    });
    send({ type: 'done', result, logs });
    // Give the IPC channel a tick to flush before exiting.
    setTimeout(() => process.exit(0), 25);
  } catch (err) {
    const error = /** @type {any} */ (err) ?? {};
    send({
      type: 'error',
      error: {
        code: error.code ?? 'BUILD_FAILED',
        message: error.message ?? String(err),
        hint: error.hint ?? null,
        details: error.details ?? null,
        name: error.name ?? 'Error',
      },
      logs,
    });
    setTimeout(() => process.exit(0), 25);
  }
});

send({ type: 'ready' });
