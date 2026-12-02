import {realpath} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {resolveIngestConfiguration} from '../apps/reviewer/ingest-api.mjs';
import {defaultIngestStateDirectory} from '../apps/reviewer/state-ownership.mjs';
import {resolveTeamConfiguration} from '../apps/reviewer/team-api.mjs';
import {backupManagedState, restoreManagedState, verifyManagedState} from './managed-state-snapshot.mjs';

const defaultWorkspace = fileURLToPath(new URL('../apps/reviewer/', import.meta.url));
const usage = `本机受管资产备份
  node scripts/state-backup.mjs backup --output <新目录> [--workspace <服务目录>]
  node scripts/state-backup.mjs verify --backup <备份目录>
  node scripts/state-backup.mjs restore --backup <备份目录> --output <新目录> [--workspace <服务目录>]

backup 与本机服务使用同样的 ASSETS_STATE_DIR、ASSETS_INGEST_CONFIG 和 ASSETS_TEAM_CONFIG。
备份包含受管入库记录与关联字节，以及启用时的共享评阅。静态目录与浏览器个人状态另行保存。`;

function parseArgs(args) {
  const [operation, ...flags] = args;
  const required = {backup:['--output'], verify:['--backup'], restore:['--backup', '--output']}[operation];
  if (!Array.isArray(required)) throw Error('请选择 backup、verify 或 restore');
  const allowed = new Set(required);
  if (operation !== 'verify') allowed.add('--workspace');
  const options = Object.create(null);
  for (let index = 0; index < flags.length; index += 2) {
    const [flag, value] = flags.slice(index, index + 2);
    if (!allowed.has(flag) || options[flag] || !value || value.startsWith('--')) throw Error(`无效参数：${flag}`);
    options[flag] = value;
  }
  for (const flag of required) if (!options[flag]) throw Error(`缺少参数 ${flag}`);
  return {operation, options};
}

async function backupConfig(staticRoot) {
  const configFile = process.env.ASSETS_INGEST_CONFIG;
  const {stateDir, projects} = await resolveIngestConfiguration({
    configFile, staticRoot, createStateDirectory:false,
    defaultStateDir:await defaultIngestStateDirectory(staticRoot, process.env.ASSETS_STATE_DIR)
  });
  const ingestProjects = configFile ? [...projects.values()].map(({projectId, datasetId, assetRoot}) =>
    ({projectId, datasetId, assetRoot})) : undefined;
  const team = process.env.ASSETS_TEAM_CONFIG
    ? await resolveTeamConfiguration(process.env.ASSETS_TEAM_CONFIG, staticRoot) : undefined;
  return {stateDir, ingestProjects, team};
}

async function execute(args) {
  const {operation, options} = parseArgs(args);
  if (operation === 'verify') return {operation, ...await verifyManagedState(options['--backup'])};

  const staticRoot = await realpath(options['--workspace'] || defaultWorkspace);
  const output = options['--output'];
  if (operation === 'backup') {
    const configuration = await backupConfig(staticRoot);
    return {operation, ...await backupManagedState({...configuration, staticRoot, output})};
  }
  const restored = await restoreManagedState({backup:options['--backup'], staticRoot, output});
  const {path:directory, ingestionConfig, sharedReviews} = restored;
  const environment = ingestionConfig
    ? {ASSETS_INGEST_CONFIG:path.join(directory, 'ingest-config.json')}
    : {ASSETS_STATE_DIR:path.join(directory, 'ingest'), ASSETS_INGEST_CONFIG:''};
  environment.ASSETS_TEAM_CONFIG = sharedReviews ? path.join(directory, 'team', 'config.json') : '';
  return {operation, ...restored, environment};
}

const args = process.argv.slice(2);
if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log(usage);
} else {
  try { console.log(JSON.stringify(await execute(args), null, 2)); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
