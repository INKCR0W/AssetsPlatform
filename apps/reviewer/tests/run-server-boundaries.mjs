import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
const python = candidates.find(command => {
  const probe = spawnSync(command, ['-c', 'import sys; print(sys.version_info.major)'], {
    encoding:'utf8', windowsHide:true
  });
  return probe.status === 0 && probe.stdout.trim() === '3';
});
if (!python) throw Error('Python 3 is required to run the server boundary tests.');

const script = fileURLToPath(new URL('./server-boundaries.test.py', import.meta.url));
const result = spawnSync(python, [script], {stdio:'inherit', windowsHide:true});
if (result.error) throw result.error;
if (result.signal) throw Error(`Server boundary tests stopped with signal ${result.signal}.`);
process.exitCode = result.status;
