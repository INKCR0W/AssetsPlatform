import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat, mkdir, open, realpath} from 'node:fs/promises';
import {createServer} from 'node:net';
import {homedir} from 'node:os';
import path from 'node:path';

const lockExitCode = 33;
const lockDirectoryName = '.assets-platform-locks';
const pythonLock = [
  'import fcntl, sys',
  'try: fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  'except BlockingIOError: sys.exit(33)',
].join('\n');

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

export async function defaultIngestStateDirectory(staticRoot, override) {
  if (override) return path.resolve(override);
  const root = await realpath(staticRoot);
  const workspaceId = hash(process.platform === 'win32' ? root.toLowerCase() : root).slice(0, 24);
  return path.join(homedir(), '.assets-platform', workspaceId);
}

function stateInUse(file, cause) {
  return Object.assign(new Error(`Asset state is already in use: ${file}. Stop the other AssetsPlatform process and retry.`, {cause}), {
    code: 'STATE_IN_USE'
  });
}

function isInside(directory, file) {
  const relative = path.relative(directory, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function stateResource(file) {
  const directory = await realpath(path.dirname(file));
  const target = path.join(directory, path.basename(file));
  if (target.split(path.sep).some(segment => segment.toLowerCase() === lockDirectoryName)) {
    throw Error(`Asset state cannot be inside the reserved ownership directory: ${target}`);
  }
  const info = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info && (!info.isFile() || info.nlink !== 1 || path.relative(await realpath(target), target))) {
    throw Error(`Asset state requires a regular file with no aliases: ${target}`);
  }
  const lockDirectory = path.join(directory, lockDirectoryName);
  return {target, lockDirectory, lockFile:path.join(lockDirectory, path.basename(target))};
}

async function claimPipe(target, fileInfo) {
  if (fileInfo.ino === 0n) throw Error(`Unable to identify asset state ownership file: ${target}`);
  const identity = hash(JSON.stringify([String(fileInfo.dev), String(fileInfo.ino)]));
  const pipe = '\\\\.\\pipe\\assets-platform-state-' + identity;
  const owner = createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      owner.once('error', reject);
      owner.listen({path:pipe, exclusive:true}, () => {
        owner.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw stateInUse(target, error);
    throw error;
  }
  owner.unref();
  return () => new Promise((resolve, reject) => {
    owner.close(error => error ? reject(error) : resolve());
  });
}

function lockDescriptor(file, target) {
  const commands = [
    ['flock', ['-n', '-E', String(lockExitCode), '3']],
    ['python3', ['-c', pythonLock]],
    ['python', ['-c', pythonLock]],
  ];
  const diagnostics = [];
  for (const [command, args] of commands) {
    const result = spawnSync(command, args, {
      stdio: ['ignore', 'ignore', 'pipe', file.fd],
      encoding: 'utf8',
      timeout: 5000,
      killSignal: 'SIGKILL',
    });
    if (result.status === 0) return;
    if (result.status === lockExitCode) throw stateInUse(target);
    diagnostics.push(`${command}: ${result.error?.code || result.stderr?.trim() || result.signal || result.status}`);
  }
  throw Error(`Could not lock asset state: ${target}. Install util-linux flock or Python 3 with fcntl. ${diagnostics.join(' | ')}`);
}

async function openOwnershipFile(lockFile) {
  try {
    return await open(lockFile, 'wx+', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const existing = await lstat(lockFile);
  if (!existing.isFile() || existing.nlink !== 1) throw Error(`Invalid asset state lock file: ${lockFile}`);
  return open(lockFile, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

async function claimResource({target, lockDirectory, lockFile}) {
  await mkdir(lockDirectory, {mode:0o700}).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const directoryInfo = await lstat(lockDirectory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
    throw Error(`Invalid asset state ownership directory: ${lockDirectory}`);
  }
  const file = await openOwnershipFile(lockFile);
  try {
    const info = await file.stat({bigint:true});
    const named = await lstat(lockFile, {bigint:true});
    if (!info.isFile() || info.nlink !== 1n || !named.isFile() || named.dev !== info.dev || named.ino !== info.ino) {
      throw Error(`Invalid asset state lock file: ${lockFile}`);
    }
    if (process.platform === 'win32') {
      const closePipe = await claimPipe(target, info);
      return async () => {
        try { await closePipe(); }
        finally { await file.close(); }
      };
    }
    // The child locks the inherited open file description. The parent's handle retains the lock.
    lockDescriptor(file, target);
    return () => file.close();
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function claimStateOwnership({ingestDirectory, teamFile}) {
  const ingest = ingestDirectory && await stateResource(path.join(ingestDirectory, 'state.json'));
  const team = teamFile && await stateResource(teamFile);
  if (ingest && team && (
    !path.relative(ingest.target, team.target) ||
    isInside(path.join(path.dirname(ingest.target), 'blobs'), team.target)
  )) {
    throw Error('Team records must be stored separately from ingestion metadata and blobs.');
  }

  const resources = [ingest, team].filter(Boolean);
  if (!resources.length) throw Error('An asset state directory or team state file is required.');
  resources.sort((a, b) => a.target.localeCompare(b.target));
  const handles = [];
  let released;
  function release() {
    released ??= Promise.allSettled(handles.map(close => close())).then(results => {
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, 'Could not release asset state ownership.');
    });
    return released;
  }
  try {
    for (const resource of resources) handles.push(await claimResource(resource));
    return {release};
  } catch (error) {
    try {
      await release();
    } catch (releaseError) {
      throw new AggregateError([error, releaseError], 'Could not claim asset state ownership.');
    }
    throw error;
  }
}
