import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const CONFLUENCE_SCOPES = new Set([
  'read:page:confluence',
  'read:confluence-content.summary'
]);

function usageAndExit(msg) {
  console.error(`Error: ${msg}`);
  console.error('Usage: node scripts/select-manifest.mjs <judge|marketplace> [--no-preview]');
  process.exit(1);
}

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith('--'));
const noPreview = args.includes('--no-preview');

if (target !== 'judge' && target !== 'marketplace') {
  usageAndExit(`Invalid target "${target ?? ''}". Expected "judge" or "marketplace".`);
}

const appsPath = path.join(repoRoot, '.forge-apps.json');
const templatePath = path.join(repoRoot, 'manifest.template.yml');
const manifestOutPath = path.join(repoRoot, 'manifest.yml');
const buildFlagsPath = path.join(repoRoot, 'src', 'generated', 'buildFlags.ts');

if (!fs.existsSync(appsPath)) {
  usageAndExit('Missing .forge-apps.json in repository root.');
}
if (!fs.existsSync(templatePath)) {
  usageAndExit('Missing manifest.template.yml in repository root.');
}

const apps = JSON.parse(fs.readFileSync(appsPath, 'utf8'));
const appId = target === 'judge' ? apps.judgeAppId : apps.marketplaceAppId;

if (typeof appId !== 'string' || !appId.startsWith('ari:cloud:ecosystem::app/')) {
  usageAndExit(`Invalid appId "${String(appId)}" in .forge-apps.json for target "${target}".`);
}

const rawTemplate = fs.readFileSync(templatePath, 'utf8');
const doc = YAML.parse(rawTemplate);

doc.app.id = appId;

if (target === 'marketplace') {
  // Lock P0-1 & P0-2: Pure single-app Jira-only Free Marketplace listing
  delete doc.app.compatibility;

  if (Array.isArray(doc.permissions?.scopes)) {
    doc.permissions.scopes = doc.permissions.scopes.filter((s) => !CONFLUENCE_SCOPES.has(s));
  }

  if (Array.isArray(doc.modules?.trigger)) {
    doc.modules.trigger = doc.modules.trigger.filter(
      (t) => !(Array.isArray(t.events) && t.events.some((ev) => String(ev).includes('confluence')))
    );
  }

  if (Array.isArray(doc.modules?.function)) {
    doc.modules.function = doc.modules.function.filter((fn) => fn.key !== 'conf-page-trigger-fn');
  }

  if (noPreview) {
    // [P1-10] & [TRAP-8]: Keep GA graph:connector + TWG functions/scopes; strip Preview modules only
    delete doc.modules['rovo:skill'];
    delete doc.modules['rovo:mcp'];
    delete doc.modules['jira:workflowValidator'];

    if (Array.isArray(doc.modules?.function)) {
      doc.modules.function = doc.modules.function.filter((fn) => fn.key !== 'workflow-validator-fn');
    }

    if (Array.isArray(doc.modules?.['rovo:agent'])) {
      for (const agent of doc.modules['rovo:agent']) {
        if (agent && typeof agent === 'object') {
          delete agent.skills;
        }
      }
    }
  }
}

const serializedYaml = YAML.stringify(doc, {
  indent: 2,
  lineWidth: 0
});

fs.writeFileSync(manifestOutPath, serializedYaml, 'utf8');

fs.mkdirSync(path.dirname(buildFlagsPath), { recursive: true });
const confluenceSyncEnabled = target === 'judge';
const flagsSource =
  target === 'judge'
    ? [
        "import api, { route, type APIResponse } from '@forge/api';",
        '',
        'export const CONFLUENCE_SYNC_ENABLED = true;',
        '',
        "export type ConfluenceStorageResponse = Pick<APIResponse, 'ok' | 'status' | 'json'>;",
        '',
        'export interface ConfluencePageStorageClient {',
        '  requestConfluence(',
        '    url: ReturnType<typeof route>,',
        '    init?: { method?: string; headers?: Record<string, string>; body?: string }',
        '  ): Promise<ConfluenceStorageResponse>;',
        '}',
        '',
        'export async function fetchConfluenceStorageFromForge(',
        '  encodedPageId: string,',
        "  modeOrClient: 'user' | 'app' | ConfluencePageStorageClient | null = 'user',",
        '  injectedClient?: ConfluencePageStorageClient | null',
        '): Promise<ConfluenceStorageResponse> {',
        '  const targetRoute = route`/wiki/api/v2/pages/${encodedPageId}?body-format=storage`;',
        "  const reqInit = { method: 'GET', headers: { Accept: 'application/json' } };",
        '  const directClient =',
        "    typeof modeOrClient === 'object' && modeOrClient !== null",
        '      ? modeOrClient',
        '      : (injectedClient ?? null);',
        '  if (directClient) {',
        '    return directClient.requestConfluence(targetRoute, reqInit);',
        '  }',
        "  if (modeOrClient === 'app') {",
        '    return api.asApp().requestConfluence(targetRoute, reqInit);',
        '  }',
        '  try {',
        '    const userRes = await api.asUser().requestConfluence(targetRoute, reqInit);',
        '    if (userRes.status === 401 || userRes.status === 403) {',
        '      return await api.asApp().requestConfluence(targetRoute, reqInit);',
        '    }',
        '    return userRes;',
        '  } catch {',
        '    return await api.asApp().requestConfluence(targetRoute, reqInit);',
        '  }',
        '}',
        '',
        'export function fetchConfluencePageStorage(',
        '  client: ConfluencePageStorageClient | null | undefined,',
        '  encodedPageId: string',
        '): Promise<ConfluenceStorageResponse> {',
        "  return fetchConfluenceStorageFromForge(encodedPageId, client ?? 'user');",
        '}',
        ''
      ].join('\n')
    : [
        'export const CONFLUENCE_SYNC_ENABLED = false;',
        '',
        'export interface ConfluenceStorageResponse {',
        '  ok: boolean;',
        '  status: number;',
        '  json(): Promise<unknown>;',
        '}',
        '',
        'export async function fetchConfluenceStorageFromForge(',
        '  _encodedPageId: string,',
        "  _modeOrClient: 'user' | 'app' | Record<string, unknown> | null = 'user',",
        '  _injectedClient?: Record<string, unknown> | null',
        '): Promise<ConfluenceStorageResponse> {',
        '  return {',
        '    ok: false,',
        '    status: 501,',
        '    async json() {',
        '      return {};',
        '    }',
        '  };',
        '}',
        '',
        'export function fetchConfluencePageStorage(',
        '  client: Record<string, unknown> | null | undefined,',
        '  encodedPageId: string',
        '): Promise<ConfluenceStorageResponse> {',
        "  return fetchConfluenceStorageFromForge(encodedPageId, client ?? 'user');",
        '}',
        ''
      ].join('\n');
fs.writeFileSync(buildFlagsPath, flagsSource, 'utf8');

console.log(
  `[select-manifest] target=${target}${noPreview ? ' (--no-preview)' : ''} appId=${appId} CONFLUENCE_SYNC_ENABLED=${confluenceSyncEnabled}`
);
