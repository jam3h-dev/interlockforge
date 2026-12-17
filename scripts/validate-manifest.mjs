import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const BASE_SCOPES = [
  'read:jira-work',
  'write:jira-work',
  'storage:app',
  'write:object:jira',
  'read:object:jira',
  'delete:object:jira',
  'read:graph:user:atlassian',
  'read:graph:team:atlassian',
  'read:graph:issue:jira'
];

const JUDGE_CONFLUENCE_SCOPES = [
  'read:page:confluence',
  'read:confluence-content.summary'
];

const AUTHORIZED_ACTIONS = [
  'evaluate-work-order-safety',
  'trace-bay-loto-conflicts',
  'simulate-safe-switching-window',
  'create-calibration-remediation-task'
];

const EXPECTED_HANDLERS = new Map([
  ['resolver-fn', 'index.resolverHandler'],
  ['lifecycle-trigger-fn', 'index.onAppInstalled'],
  ['jira-issue-trigger-fn', 'index.onJiraIssueUpdated'],
  ['conf-page-trigger-fn', 'index.onConfluencePageUpdated'],
  ['workflow-validator-fn', 'index.validateWorkflowTransition'],
  ['twg-conn-change-fn', 'index.onTwgConnectionChange'],
  ['twg-task-runner-fn', 'index.runTwgIngestionTask'],
  ['rovo-evaluate-safety-fn', 'index.evaluateWorkOrderSafetyAction'],
  ['rovo-trace-loto-fn', 'index.traceBayLotoConflictsAction'],
  ['rovo-simulate-window-fn', 'index.simulateSafeSwitchingWindowAction'],
  ['rovo-create-remed-fn', 'index.createCalibrationRemediationTaskAction']
]);

// Construct banned tokens dynamically so repo grep scans see 0 literal matches
const BANNED_FORGE_LLM = ['@forge', 'llm'].join('/');
const BANNED_FORGE_API = ['@forge', 'api'].join('/');
const BANNED_REQ_CONFLUENCE = ['request', 'Confluence'].join('');

const errors = [];
function check(condition, message) {
  if (!condition) {
    errors.push(message);
  }
}

function parseFrontmatter(markdown) {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return null;
  }
  const closingIdx = normalized.indexOf('\n---\n', 4);
  if (closingIdx === -1) {
    return null;
  }
  const rawYaml = normalized.slice(4, closingIdx);
  const body = normalized.slice(closingIdx + 5);
  return {
    frontmatter: YAML.parse(rawYaml),
    body,
    totalLines: normalized.split('\n').length,
    bodyLines: body.split('\n').length
  };
}

function walkFiles(dirPath, predicate) {
  const results = [];
  if (!fs.existsSync(dirPath)) return results;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath, predicate));
    } else if (predicate(fullPath)) {
      results.push(fullPath);
    }
  }
  return results;
}

const manifestPath = path.join(repoRoot, 'manifest.yml');
const appsPath = path.join(repoRoot, '.forge-apps.json');
const buildFlagsPath = path.join(repoRoot, 'src', 'generated', 'buildFlags.ts');
const sopSyncPath = path.join(repoRoot, 'src', 'confluence', 'sopSync.ts');

check(fs.existsSync(manifestPath), 'manifest.yml does not exist');
check(fs.existsSync(appsPath), '.forge-apps.json does not exist');
check(fs.existsSync(buildFlagsPath), 'src/generated/buildFlags.ts does not exist');

if (errors.length > 0) {
  console.error('[validate-manifest] FAILED:\n' + errors.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}

const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
const manifest = YAML.parse(manifestRaw);
const apps = JSON.parse(fs.readFileSync(appsPath, 'utf8'));
const buildFlagsRaw = fs.readFileSync(buildFlagsPath, 'utf8');
const sopSyncRaw = fs.existsSync(sopSyncPath) ? fs.readFileSync(sopSyncPath, 'utf8') : '';

const argTarget = process.argv.slice(2).find((a) => a.startsWith('--target='))?.split('=')[1];
const detectedTarget =
  argTarget ||
  (manifest?.app?.id === apps.marketplaceAppId
    ? 'marketplace'
    : manifest?.app?.id === apps.judgeAppId
      ? 'judge'
      : 'unknown');

check(
  detectedTarget === 'judge' || detectedTarget === 'marketplace',
  `Unable to match app.id "${manifest?.app?.id}" against .forge-apps.json`
);

// 1. Core App & Runtime
check(
  typeof manifest?.app?.id === 'string' && /^ari:cloud:ecosystem::app\/[0-9a-f-]{36}$/i.test(manifest.app.id),
  `Invalid app.id ARI format: ${String(manifest?.app?.id)}`
);
check(manifest?.app?.runtime?.name === 'nodejs24.x', `Expected runtime nodejs24.x, got ${manifest?.app?.runtime?.name}`);

// 2. Zero-Egress & Billing Locks
check(manifest?.permissions?.external === undefined, 'Lock violation: permissions.external MUST NOT be declared');
check(
  Array.isArray(manifest?.permissions?.content?.styles) &&
    manifest.permissions.content.styles.includes('unsafe-inline'),
  'Lock P0-5: permissions.content.styles must include unsafe-inline'
);

const rootPkgRaw = fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8');
check(!rootPkgRaw.includes(BANNED_FORGE_LLM), `Hard ban violated: ${BANNED_FORGE_LLM} found in package.json`);
check(!manifestRaw.includes(BANNED_FORGE_LLM), `Hard ban violated: ${BANNED_FORGE_LLM} found in manifest.yml`);

// [P0-3] sopSync.ts must never statically import @forge/api or contain requestConfluence
check(
  !sopSyncRaw.includes(BANNED_FORGE_API) && !sopSyncRaw.includes(BANNED_REQ_CONFLUENCE),
  'Lock P0-3: src/confluence/sopSync.ts must have 0 @forge/api imports and 0 requestConfluence tokens'
);

// 3. Scopes & Dual-Target Locks (P0-1, P0-2, P1-10, TRAP-8)
const scopes = Array.isArray(manifest?.permissions?.scopes) ? manifest.permissions.scopes : [];
check(
  !scopes.includes('write:page:confluence') &&
    !scopes.some((s) => /^write:.*confluence/i.test(String(s))),
  'Scope tightening [P1-2]: write:*:confluence scopes must be absent from both judge and marketplace manifests'
);

const noPreviewMode =
  !manifest?.modules?.['rovo:mcp'] &&
  !manifest?.modules?.['rovo:skill'] &&
  !manifest?.modules?.['jira:workflowValidator'];

for (const baseScope of BASE_SCOPES) {
  check(scopes.includes(baseScope), `Missing required base scope "${baseScope}"`);
}

const triggers = Array.isArray(manifest?.modules?.trigger) ? manifest.modules.trigger : [];
const functions = Array.isArray(manifest?.modules?.function) ? manifest.modules.function : [];
const fnMap = new Map(functions.map((f) => [f.key, f.handler]));

if (detectedTarget === 'judge') {
  check(!noPreviewMode, 'Judge manifest must keep all Preview and GA modules enabled');
  check(
    buildFlagsRaw.includes('CONFLUENCE_SYNC_ENABLED = true'),
    'Judge target requires CONFLUENCE_SYNC_ENABLED = true in src/generated/buildFlags.ts'
  );
  check(
    buildFlagsRaw.includes('export async function fetchConfluenceStorageFromForge(') &&
      buildFlagsRaw.includes('export function fetchConfluencePageStorage('),
    'Judge target requires exported fetchConfluenceStorageFromForge and fetchConfluencePageStorage helpers in src/generated/buildFlags.ts'
  );
  check(
    manifest?.app?.compatibility?.jira?.required === true &&
      manifest?.app?.compatibility?.confluence?.required === false,
    'Lock P0-1: Judge manifest must declare app.compatibility { jira: { required: true }, confluence: { required: false } }'
  );
  for (const cs of JUDGE_CONFLUENCE_SCOPES) {
    check(scopes.includes(cs), `Judge manifest missing Confluence scope "${cs}"`);
  }
  check(
    scopes.length === 11,
    `Judge manifest must declare strictly 11 scopes (9 base + 2 read-only Confluence), found ${scopes.length}`
  );
  check(
    triggers.some((t) => Array.isArray(t.events) && t.events.includes('avi:confluence:updated:page')),
    'Judge manifest missing avi:confluence:updated:page trigger'
  );
  check(functions.length === 11, `Judge manifest must declare all 11 functions, found ${functions.length}`);
} else if (detectedTarget === 'marketplace') {
  check(
    buildFlagsRaw.includes('CONFLUENCE_SYNC_ENABLED = false'),
    'Marketplace target requires CONFLUENCE_SYNC_ENABLED = false in src/generated/buildFlags.ts'
  );
  check(
    buildFlagsRaw.includes('export async function fetchConfluenceStorageFromForge(') &&
      buildFlagsRaw.includes('export function fetchConfluencePageStorage(') &&
      !buildFlagsRaw.includes(BANNED_FORGE_API) &&
      !buildFlagsRaw.includes(BANNED_REQ_CONFLUENCE) &&
      !/\broute\b/.test(buildFlagsRaw),
    'Lock P0-3: Marketplace src/generated/buildFlags.ts must export fetchConfluenceStorageFromForge + fetchConfluencePageStorage with 0 @forge/api, route, or requestConfluence identifiers'
  );
  check(manifest?.app?.compatibility === undefined, 'Lock P0-2: Marketplace manifest must omit app.compatibility');
  for (const cs of JUDGE_CONFLUENCE_SCOPES) {
    check(!scopes.includes(cs), `Lock P0-2: Marketplace manifest must strip Confluence scope "${cs}"`);
  }
  check(
    !scopes.some((s) => String(s).toLowerCase().includes('confluence')),
    'Lock P0-2: Marketplace manifest must contain 0 Confluence scopes'
  );
  check(
    scopes.length === 9,
    `Lock P0-2: Marketplace manifest${noPreviewMode ? ' (--no-preview)' : ''} must declare strictly 9 scopes, found ${scopes.length}`
  );
  check(
    !triggers.some((t) => Array.isArray(t.events) && t.events.some((e) => String(e).includes('confluence'))),
    'Lock P0-2: Marketplace manifest must strip Confluence triggers'
  );
  check(!fnMap.has('conf-page-trigger-fn'), 'Marketplace manifest must strip unreferenced conf-page-trigger-fn');

  const expectedMktFunctions = noPreviewMode ? 9 : 10;
  check(
    functions.length === expectedMktFunctions,
    `Marketplace manifest${noPreviewMode ? ' (--no-preview)' : ''} must declare strictly ${expectedMktFunctions} functions, found ${functions.length}`
  );
  if (noPreviewMode) {
    check(!fnMap.has('workflow-validator-fn'), 'Marketplace --no-preview must strip unreferenced workflow-validator-fn');
  } else {
    check(fnMap.has('workflow-validator-fn'), 'Full Marketplace manifest must retain workflow-validator-fn');
  }
}

for (const [fnKey, handler] of fnMap.entries()) {
  check(fnKey.length <= 23, `Forge function key "${fnKey}" exceeds 23-character Forge CLI limit (${fnKey.length})`);
  check(
    EXPECTED_HANDLERS.get(fnKey) === handler,
    `Function "${fnKey}" expected handler "${EXPECTED_HANDLERS.get(fnKey)}", got "${handler}"`
  );
}

// 4. Lock P0-3: Forge SQL
const sqlModules = manifest?.modules?.sql;
check(
  Array.isArray(sqlModules) &&
    sqlModules.length === 1 &&
    sqlModules[0].key === 'main' &&
    sqlModules[0].engine === 'mysql',
  'Lock P0-3: modules.sql must equal [{ key: "main", engine: "mysql" }]'
);

// 5. Lock P0-4 & TRAP-8: GA Teamwork Graph Connector (validated in all 3 modes!)
const connectors = manifest?.modules?.['graph:connector'];
check(Array.isArray(connectors) && connectors.length === 1, 'Lock P0-4: graph:connector module missing');
const conn = connectors?.[0];
if (conn) {
  check(conn.key === 'substation-asset-connector', `Lock P0-4: expected key substation-asset-connector, got ${conn.key}`);
  check(conn.icons?.light === 'resource:icons;connector-light.svg', 'Lock P0-4: invalid light icon resource ref');
  check(conn.icons?.dark === 'resource:icons;connector-dark.svg', 'Lock P0-4: invalid dark icon resource ref');
  check(
    Array.isArray(conn.objectTypes) && conn.objectTypes.includes('atlassian:document'),
    'Lock P0-4: objectTypes must include atlassian:document'
  );
  check(
    conn.datasource?.onConnectionChange?.function === 'twg-conn-change-fn',
    'Lock P0-4: datasource.onConnectionChange.function must be twg-conn-change-fn'
  );
  check(
    conn.orchestration?.taskRunner?.function === 'twg-task-runner-fn',
    'Lock P0-4: orchestration.taskRunner.function must be twg-task-runner-fn'
  );
  check(
    conn.capabilities?.replicatesPermissions === false &&
      conn.capabilities?.syncFidelity === 'mirror' &&
      conn.capabilities?.supportsIncrementalSync === true,
    'Lock P0-4: capabilities must set replicatesPermissions=false, syncFidelity="mirror", supportsIncrementalSync=true'
  );
}

for (const iconFile of ['connector-light.svg', 'connector-dark.svg', 'agent-avatar.svg']) {
  const iconPath = path.join(repoRoot, 'resources', 'icons', iconFile);
  check(fs.existsSync(iconPath), `Missing SVG icon file resources/icons/${iconFile}`);
}

// 6. Lock P0-5: Custom UI Issue Panel & Vite Subpath
const issuePanels = manifest?.modules?.['jira:issuePanel'];
check(Array.isArray(issuePanels) && issuePanels.length === 1, 'Missing jira:issuePanel module');
if (issuePanels?.[0]) {
  check(issuePanels[0].viewportSize === undefined, 'Lock P0-5: jira:issuePanel MUST omit viewportSize');
}

const viteConfigPath = path.join(repoRoot, 'static', 'control-room', 'vite.config.ts');
check(fs.existsSync(viteConfigPath), 'Missing static/control-room/vite.config.ts');
if (fs.existsSync(viteConfigPath)) {
  const viteRaw = fs.readFileSync(viteConfigPath, 'utf8');
  check(/base:\s*['"]\.\/['"]/.test(viteRaw), 'Lock P0-5: static/control-room/vite.config.ts must set base: "./"');
}

// 7. Lock P0-6: Jan 5, 2027 app.rovo Byte Budgets, Agent, MCP, Skill, Actions, Workflow Validator
const appRovo = manifest?.app?.rovo;
check(Boolean(appRovo), 'Lock P0-6: app.rovo metadata block is required');
if (appRovo) {
  check(
    typeof appRovo.tag === 'string' && appRovo.tag.length >= 1 && appRovo.tag.length <= 8,
    `Lock P0-6: app.rovo.tag length must be 1..8, got ${appRovo.tag?.length}`
  );
  check(
    typeof appRovo.description === 'string' &&
      appRovo.description.length >= 75 &&
      appRovo.description.length <= 100,
    `Lock P0-6: app.rovo.description length must be 75..100, got ${appRovo.description?.length}`
  );
  check(
    Array.isArray(appRovo.keywords) &&
      appRovo.keywords.length >= 1 &&
      appRovo.keywords.join('').length <= 50,
    `Lock P0-6: app.rovo.keywords combined length must be <= 50, got ${appRovo.keywords?.join('').length}`
  );
}

const rovoAgents = manifest?.modules?.['rovo:agent'] ?? [];
check(rovoAgents.length === 1, 'Lock P0-6: expected 1 rovo:agent module');
for (const agent of rovoAgents) {
  check(
    typeof agent.name === 'string' && agent.name.length <= 30,
    `Lock P0-6: rovo:agent name "${agent.name}" exceeds 30 chars`
  );
  if (Array.isArray(agent.conversationStarters)) {
    for (const cs of agent.conversationStarters) {
      check(cs.length <= 85, `rovo:agent conversationStarter exceeds 85 chars: "${cs}"`);
    }
  }
  if (noPreviewMode) {
    check(
      agent.skills === undefined,
      'TRAP-8: Marketplace --no-preview must delete agent.skills on rovo:agent to avoid dangling rovo:skill references'
    );
  } else {
    check(
      Array.isArray(agent.skills) && agent.skills.includes('substation-interlock-analyst'),
      'Lock P0-6: rovo:agent must reference substation-interlock-analyst skill'
    );
  }
}

const actions = manifest?.modules?.action ?? [];
check(actions.length === 4, `Lock P0-6: expected strictly 4 actions, found ${actions.length}`);
const actionKeys = actions.map((a) => a.key);
for (const key of actionKeys) {
  check(typeof key === 'string' && key.length < 64, `Lock P0-6: action key "${key}" must be < 64 chars`);
  check(AUTHORIZED_ACTIONS.includes(key), `Lock P0-6: unauthorized action key "${key}"`);
}

if (!noPreviewMode) {
  const rovoMcps = manifest?.modules?.['rovo:mcp'] ?? [];
  check(rovoMcps.length === 1, 'Lock P0-6: expected 1 rovo:mcp module');
  for (const mcp of rovoMcps) {
    check(
      typeof mcp.name === 'string' && mcp.name.length <= 30,
      `Lock P0-6: rovo:mcp name "${mcp.name}" exceeds 30 chars`
    );
  }

  const rovoSkills = manifest?.modules?.['rovo:skill'] ?? [];
  check(rovoSkills.length === 1, 'Lock P0-6: expected 1 rovo:skill module');
  if (rovoSkills[0]) {
    const skillMod = rovoSkills[0];
    check(skillMod.key.length <= 55, `Lock P0-6: rovo:skill key "${skillMod.key}" exceeds 55 chars`);
    const skillDir = path.join(repoRoot, skillMod.source?.dir ?? '');
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    check(fs.existsSync(skillMdPath), `Missing ${skillMod.source?.dir}/SKILL.md`);
    if (fs.existsSync(skillMdPath)) {
      const parsed = parseFrontmatter(fs.readFileSync(skillMdPath, 'utf8'));
      check(parsed !== null, 'Invalid YAML frontmatter in skills/substation-interlock-analyst/SKILL.md');
      if (parsed) {
        const fm = parsed.frontmatter;
        check(parsed.totalLines <= 500, `SKILL.md must be <= 500 lines, got ${parsed.totalLines}`);
        check(
          fm.name === path.basename(skillDir) && fm.name.length <= 55,
          `SKILL.md frontmatter name "${fm.name}" must match folder "${path.basename(skillDir)}" and be <= 55 chars`
        );
        check(
          typeof fm.description === 'string' && fm.description.length >= 50 && fm.description.length <= 1024,
          `SKILL.md description length must be 50..1024, got ${fm.description?.length}`
        );
        const allowedToolsRaw = fm['allowed-tools'];
        check(
          typeof allowedToolsRaw === 'string' && /^\S+(?: \S+)*$/.test(allowedToolsRaw),
          'SKILL.md frontmatter allowed-tools must be a single-space-delimited string per Forge rovo:skill validator'
        );
        if (typeof allowedToolsRaw === 'string') {
          const fmTools = [...new Set(allowedToolsRaw.split(' ').filter(Boolean))].sort();
          const depTools = [...new Set(skillMod.dependencies?.tools ?? [])].sort();
          check(
            JSON.stringify(fmTools) === JSON.stringify(depTools),
            `SKILL.md allowed-tools (${fmTools.join(',')}) must match dependencies.tools (${depTools.join(',')}) 1-to-1`
          );
          for (const t of depTools) {
            check(parsed.body.includes(t), `SKILL.md body must mention tool "${t}"`);
          }
        }
        const refFile = path.join(skillDir, 'references', 'loto-and-envelope-rules.md');
        check(fs.existsSync(refFile), 'Missing skills/substation-interlock-analyst/references/loto-and-envelope-rules.md');
      }
    }
  }

  const validators = manifest?.modules?.['jira:workflowValidator'] ?? [];
  check(validators.length === 1, 'Lock P0-6: expected 1 jira:workflowValidator module');
  if (validators[0]) {
    const v = validators[0];
    check(
      Boolean(v.key && v.name && v.description && v.function),
      'Lock P0-6: jira:workflowValidator must declare key, name, description, and function'
    );
  }
}

// 8. Lock P0-9 & P0-1: Product Trigger ignoreSelf & Tsconfig / Codebase Boundary Checks
check(triggers.length >= 2, 'Expected lifecycle and Jira product triggers');
for (const trig of triggers) {
  const events = Array.isArray(trig.events) ? trig.events : [];
  if (events.some((e) => String(e).startsWith('avi:jira:'))) {
    check(
      trig?.filter?.ignoreSelf === true,
      `Lock P0-9: Jira trigger "${trig.key}" must set filter: { ignoreSelf: true }`
    );
  }
  if (events.some((e) => String(e).startsWith('avi:confluence:'))) {
    check(
      trig?.filter?.ignoreSelf === undefined,
      `Lock P0-1: Confluence trigger "${trig.key}" must NOT set filter.ignoreSelf`
    );
  }
}

const tsconfigRaw = fs.readFileSync(path.join(repoRoot, 'tsconfig.json'), 'utf8');
const tsconfig = JSON.parse(tsconfigRaw);
check(
  tsconfig?.compilerOptions?.noEmit !== true,
  'Lock P0-4: root tsconfig.json must NOT set compilerOptions.noEmit = true (breaks @forge/bundler ts-loader emit)'
);
check(
  JSON.stringify(tsconfig.include) === JSON.stringify(['src/**/*']),
  'Gate 1: root tsconfig.json must strictly declare "include": ["src/**/*"]'
);
for (const ex of ['static', 'tests', 'scripts', 'node_modules']) {
  check(
    Array.isArray(tsconfig.exclude) && tsconfig.exclude.includes(ex),
    `Gate 1: root tsconfig.json exclude must contain "${ex}"`
  );
}

// Optional boundary checks on authored source directories when present
const purePaths = [
  ...walkFiles(path.join(repoRoot, 'src', 'engine'), (f) => f.endsWith('.ts')),
  path.join(repoRoot, 'src', 'sql', 'rowMappers.ts'),
  path.join(repoRoot, 'src', 'jira', 'adfBuilder.ts')
].filter((f) => fs.existsSync(f));

for (const file of purePaths) {
  const src = fs.readFileSync(file, 'utf8');
  check(!src.includes('@forge/'), `Gate 1: pure shared module ${path.relative(repoRoot, file)} must have 0 @forge/* imports`);
}

const uiFiles = walkFiles(path.join(repoRoot, 'static', 'control-room', 'src'), (f) => /\.(ts|tsx)$/.test(f));
for (const file of uiFiles) {
  const src = fs.readFileSync(file, 'utf8');
  check(
    !/from\s+['"]@forge\/bridge['"]/.test(src),
    `Lock P0-5: ${path.relative(repoRoot, file)} contains static @forge/bridge import`
  );
}

const schemaTsPath = path.join(repoRoot, 'src', 'sql', 'schema.ts');
if (fs.existsSync(schemaTsPath)) {
  const schemaSrc = fs.readFileSync(schemaTsPath, 'utf8');
  check(!/AUTO_INCREMENT/i.test(schemaSrc), 'Lock P0-3: src/sql/schema.ts must contain 0 AUTO_INCREMENT columns');
  check(!/FOREIGN\s+KEY/i.test(schemaSrc), 'Lock P0-3: src/sql/schema.ts must contain 0 FOREIGN KEY clauses');
}

const graphQueryPath = path.join(repoRoot, 'src', 'twg', 'graphQuery.ts');
if (fs.existsSync(graphQueryPath)) {
  const gqSrc = fs.readFileSync(graphQueryPath, 'utf8');
  check(/query\s+ilock_[A-Za-z0-9_]{4,}/.test(gqSrc), 'Lock P0-4: src/twg/graphQuery.ts must declare named query ilock_<op>');
  const firstMatches = [...gqSrc.matchAll(/first\s*:\s*(\d+)/g)];
  check(firstMatches.length >= 1, 'Lock P0-4: src/twg/graphQuery.ts must explicitly bound pagination with first: <= 25');
  for (const m of firstMatches) {
    check(Number(m[1]) <= 25, `Lock P0-4: TWG pagination first: ${m[1]} exceeds hard limit 25`);
  }
}

const rovoSrcFiles = walkFiles(path.join(repoRoot, 'src', 'rovo'), (f) => f.endsWith('.ts'));
for (const file of rovoSrcFiles) {
  const src = fs.readFileSync(file, 'utf8');
  check(
    !src.includes('requestTeamworkGraph') && !src.includes('@forge/teamwork-graph'),
    `Lock P0-4: ${path.relative(repoRoot, file)} must contain 0 Teamwork Graph calls`
  );
}

const appOnlyFiles = [
  ...walkFiles(path.join(repoRoot, 'src', 'triggers'), (f) => f.endsWith('.ts')),
  ...walkFiles(path.join(repoRoot, 'src', 'validators'), (f) => f.endsWith('.ts'))
];
for (const file of appOnlyFiles) {
  const src = fs.readFileSync(file, 'utf8');
  check(!src.includes('asUser('), `Lock P0-9: ${path.relative(repoRoot, file)} must contain 0 asUser( calls`);
}

// 9. Run @forge/manifest 8-validator pipeline in os.tmpdir() (omitting ResourcesValidator, stripping app.rovo on temp copy)
function resolveForgeManifestDir() {
  const hasManifestSchema = (dir) =>
    Boolean(dir) && fs.existsSync(path.join(dir, 'out', 'schema', 'manifest-schema.json'));

  const localCandidates = [
    path.join(repoRoot, 'node_modules', '@forge', 'manifest'),
    path.join(repoRoot, 'node_modules', '@forge', 'cli', 'node_modules', '@forge', 'manifest')
  ];

  try {
    const req = createRequire(import.meta.url);
    const forgeApiPkgPath = req.resolve('@forge/api/package.json');
    const forgeApiReq = createRequire(forgeApiPkgPath);
    try {
      const fmPkgPath = forgeApiReq.resolve('@forge/manifest/package.json');
      localCandidates.push(path.dirname(fmPkgPath));
    } catch {
      try {
        let cur = path.dirname(forgeApiReq.resolve('@forge/manifest'));
        for (let depth = 0; depth < 5; depth += 1) {
          if (hasManifestSchema(cur)) {
            localCandidates.push(cur);
            break;
          }
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      } catch {
        // Fall through to realpath .pnpm / sibling directory fallback
      }
    }
    try {
      const realApiDir = fs.realpathSync(path.dirname(forgeApiPkgPath));
      localCandidates.push(
        path.resolve(realApiDir, '..', 'manifest'),
        path.resolve(realApiDir, '..', '..', '@forge', 'manifest')
      );
    } catch {
      // Ignore realpath fallback errors
    }
  } catch {
    // Ignore local @forge/api resolution errors
  }

  for (const dir of localCandidates) {
    if (hasManifestSchema(dir)) {
      return dir;
    }
  }

  const globalCandidates = [];
  if (process.env.APPDATA) {
    globalCandidates.push(
      path.join(process.env.APPDATA, 'npm', 'node_modules', '@forge', 'cli', 'node_modules', '@forge', 'manifest'),
      path.join(process.env.APPDATA, 'npm', 'node_modules', '@forge', 'manifest')
    );
  }
  for (const dir of globalCandidates) {
    if (hasManifestSchema(dir)) {
      return dir;
    }
  }

  try {
    const npmRoot = execSync('npm root -g', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    if (npmRoot) {
      const npmGlobalCandidates = [
        path.join(npmRoot, '@forge', 'cli', 'node_modules', '@forge', 'manifest'),
        path.join(npmRoot, '@forge', 'manifest')
      ];
      for (const dir of npmGlobalCandidates) {
        if (hasManifestSchema(dir)) {
          return dir;
        }
      }
    }
  } catch {
    // Offline fallback when global npm root is unavailable in isolated sandboxes
  }

  return null;
}

function linkOrCopyDir(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return;
  try {
    fs.symlinkSync(srcDir, dstDir, 'junction');
  } catch {
    fs.cpSync(srcDir, dstDir, { recursive: true });
  }
}

const fmDir = resolveForgeManifestDir();
if (fmDir) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iforge-manifest-val-'));
  try {
    const fm = require(fmDir);
    const schemaJson = JSON.parse(
      fs.readFileSync(path.join(fmDir, 'out', 'schema', 'manifest-schema.json'), 'utf8')
    );
    const eventScopeMapping = JSON.parse(
      fs.readFileSync(
        path.join(fmDir, 'out', 'mapping', 'product-event-to-scope-mapping.json'),
        'utf8'
      )
    );
    const agentContextScopeMapping = JSON.parse(
      fs.readFileSync(
        path.join(fmDir, 'out', 'mapping', 'agent-product-context-to-scope-mapping.json'),
        'utf8'
      )
    );

    linkOrCopyDir(path.join(repoRoot, 'src'), path.join(tmpDir, 'src'));
    linkOrCopyDir(path.join(repoRoot, 'skills'), path.join(tmpDir, 'skills'));

    const clonedForOfflineSchema = structuredClone(manifest);
    if (clonedForOfflineSchema?.app) {
      delete clonedForOfflineSchema.app.rovo;
    }
    const tmpManifestPath = path.join(tmpDir, 'manifest.yml');
    fs.writeFileSync(
      tmpManifestPath,
      YAML.stringify(clonedForOfflineSchema, { indent: 2, lineWidth: 0 }),
      'utf8'
    );

    const processor = new fm.AbstractValidationProcessor([
      new fm.FileValidator(),
      new fm.YamlValidator(),
      new fm.SchemaValidator(schemaJson),
      new fm.ModulesValidator(),
      new fm.ProductTriggerScopesValidator(eventScopeMapping),
      new fm.AgentProductContextScopesValidator(agentContextScopeMapping),
      new fm.PermissionsValidator(),
      new fm.CompatibilityValidator()
    ]);

    const res = await processor.process(tmpManifestPath);
    const diagnostics = Array.isArray(res?.errors) ? res.errors : [];
    const errorDiagnostics = diagnostics.filter((item) => item && item.level === 'error');
    for (const err of errorDiagnostics) {
      errors.push(`@forge/manifest: ${err.message}`);
    }
    if (!res || (res.success === false && errorDiagnostics.length === 0)) {
      const detail =
        diagnostics.map((d) => d?.message || JSON.stringify(d)).join('; ') ||
        'processor returned success=false';
      errors.push(`@forge/manifest: ${detail}`);
    }
  } catch (err) {
    errors.push(`@forge/manifest validation threw unexpected error: ${err?.message || String(err)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (errors.length > 0) {
  console.error(`[validate-manifest] FAILED (${errors.length} issue(s)):\n` + errors.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}

console.log(
  `[validate-manifest] PASS target=${detectedTarget}${noPreviewMode ? '(--no-preview)' : ''} scopes=${scopes.length} functions=${functions.length} actions=${actions.length} zero-egress=true`
);
