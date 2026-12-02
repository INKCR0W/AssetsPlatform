import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

const STARTUP_TIMEOUT_MS = 5000;
const STDERR_TAIL_LENGTH = 4096;

export function startLocalTestServer(script, {cwd, stateDir, teamConfig = ''}) {
  const child = spawn(process.execPath, [script], {
    cwd,
    env: {
      ...process.env, PORT: '0', ASSETS_STATE_DIR: stateDir,
      ASSETS_INGEST_CONFIG: '', ASSETS_TEAM_CONFIG: teamConfig
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let childError;
  child.on('error', error => { childError = error; });
  const closed = new Promise(resolve => {
    child.once('close', (code, signal) => resolve({code, signal}));
  });

  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL_LENGTH);
  });

  const started = new Promise(resolve => {
    const lines = createInterface({input: child.stdout});
    lines.on('line', line => {
      const ready = /^Asset Review: (http:\/\/127\.0\.0\.1:[1-9]\d*)\/$/.exec(line);
      if (ready) resolve(ready[1]);
    });
  });

  return {
    async waitUntilReady() {
      let timer;
      try {
        return await Promise.race([
          started,
          closed.then(({code, signal}) => {
            if (childError) throw Error(`Local server process failed: ${childError.message}`, {cause: childError});
            const status = signal ? `signal ${signal}` : `code ${code}`;
            const details = stderr.trim();
            throw Error(`Local server exited before ready (${status})${details ? `\n${details}` : ''}`);
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('Local server startup timeout')), STARTUP_TIMEOUT_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async stop(signal = 'SIGTERM') {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill(signal);
      await closed;
    },
  };
}
