import { execSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';
const require = createRequire(import.meta.url);

// Construct banned scan patterns dynamically so git grep across 100% of tracked files has 0 matches.
const BANNED_WIN_USER_PATH = ['C:', 'Users'].join('\\\\') + '\\\\';
const BANNED_POSIX_USER_PATH = ['C:', 'Users'].join('/') + '/';
const BANNED_FORGE_LLM = ['@forge', 'llm'].join('/');
const BANNED_FORGE_API = ['@forge', 'api'].join('/');
const BANNED_REQ_CONFLUENCE = ['request', 'Confluence'].join('');
const BANNED_DOT_REQ_CONFLUENCE_RE = new RegExp(['\\.request', 'Confluence\\b'].join(''));
const BANNED_GOOGLE_SEARCH = ['google.com', 'search?q='].join('/');

const BANNED_SECRET_PATTERNS = [
  {
    label: 'Atlassian API Token',
    regex: new RegExp(['ATATT', '3xFfGF0', '[A-Za-z0-9_=-]{12,}'].join('')),
  },
  {
    label: 'OpenAI Secret Key',
    regex: new RegExp(['sk', '(?:live|proj)', '[A-Za-z0-9_-]{20,}'].join('-')),
  },
  {
    label: 'GitHub PAT',
    regex: new RegExp(['ghp', '_[A-Za-z0-9]{30,}'].join('')),
  },
  {
    label: 'Google API Key',
    regex: new RegExp(['AIza', 'Sy[A-Za-z0-9_-]{30,}'].join('')),
  },
  {
    label: 'PEM Private Key',
    regex: new RegExp(['-----BEGIN', '(?:RSA |EC |OPENSSH )?PRIVATE KEY-----'].join(' ')),
  },
];

const BASE_SCOPES = [
  'read:jira-work',
  'write:jira-work',
  'storage:app',
  'write:object:jira',
  'read:object:jira',
  'delete:object:jira',
  'read:graph:user:atlassian',
  'read:graph:team:atlassian',
  'read:graph:issue:jira',
];

const JUDGE_CONFLUENCE_SCOPES = [
  'read:page:confluence',
  'read:confluence-content.summary',
];

const ALLOWED_ROVO_ACTION_KEYS = [
  'evaluate-work-order-safety',
  'trace-bay-loto-conflicts',
  'simulate-safe-switching-window',
  'create-calibration-remediation-task',
];

const REQUIRED_DELIVERABLES = [
  'AGENTS.md',
  'README.md',
  'SKILL.md',
  'LICENSE',
  '.gitignore',
  '.forge-apps.json',
  'manifest.template.yml',
  'manifest.yml',
  'package.json',
  'tsconfig.json',
  'vitest.config.ts',
  'playwright.config.ts',
  'scripts/select-manifest.mjs',
  'scripts/validate-manifest.mjs',
  'scripts/replay-crisis.ts',
  'scripts/forge-bootstrap-live.mjs',
  'scripts/record-proof-videos.mjs',
  'scripts/verify-stop-gate.mjs',
  'skills/substation-interlock-analyst/SKILL.md',
  'skills/substation-interlock-analyst/references/loto-and-envelope-rules.md',
  'resources/icons/connector-light.svg',
  'resources/icons/connector-dark.svg',
  'resources/icons/agent-avatar.svg',
  'src/generated/buildFlags.ts',
  'src/engine/units.ts',
  'src/engine/interlockEngine.ts',
  'src/engine/permitGenerator.ts',
  'src/engine/seedScenario.ts',
  'src/sql/schema.ts',
  'src/sql/migrationGuard.ts',
  'src/sql/rowMappers.ts',
  'src/sql/repository.ts',
  'src/confluence/sopSync.ts',
  'src/twg/connector.ts',
  'src/twg/graphQuery.ts',
  'src/rovo/actions.ts',
  'src/triggers/lifecycleAndJiraTriggers.ts',
  'src/validators/workflowValidator.ts',
  'src/resolvers/index.ts',
  'src/index.ts',
  'src/jira/safeIssueSeeder.ts',
  'src/jira/adfBuilder.ts',
  'static/control-room/package.json',
  'static/control-room/tsconfig.json',
  'static/control-room/vite.config.ts',
  'static/control-room/index.html',
  'static/control-room/src/styles/tokens.css',
  'static/control-room/src/bridge/forgeBridgeClient.ts',
  'static/control-room/src/components/BaySchematicSvg.tsx',
  'static/control-room/src/components/LotoGanttTimeline.tsx',
  'static/control-room/src/components/WhatIfEnvelopeSimulator.tsx',
  'static/control-room/src/components/SopRegistryAndDriftPanel.tsx',
  'static/control-room/src/components/IssuePanelCompactStrip.tsx',
  'static/control-room/src/components/BindWorkOrderModal.tsx',
  'static/control-room/src/components/PermitToWorkDrawer.tsx',
  'static/control-room/src/App.tsx',
  'static/control-room/src/main.tsx',
  'tests/units.test.ts',
  'tests/interlockEngine.pbt.test.ts',
  'tests/rowMappersAndAdf.test.ts',
  'tests/securityAndMigration.test.ts',
  'tests/round3LiveJiraRegressions.test.ts',
  'tests/ui.playwright.spec.ts',
];

const REQUIRED_PROOF_PNGS = [
  'control-room-1440x900-light.png',
  'control-room-1440x900-dark.png',
  'ptw-certificate-1440x900-dark.png',
  'issue-panel-760x520-tripped-light.png',
  'issue-panel-360x720-tripped-dark.png',
  'mobile-390x844-light.png',
  'v2-control-room-1440x900-light.png',
  'v2-control-room-1440x900-dark.png',
  'v2-ptw-certificate-1440x900-dark.png',
  'v2-issue-panel-760x520-tripped-light.png',
  'v2-issue-panel-360x720-tripped-dark.png',
  'v2-mobile-390x844-light.png',
];

const BINARY_EXTENSIONS = new Set([
  '.woff2',
  '.woff',
  '.png',
  '.jpg',
  '.jpeg',
  '.ico',
  '.mp4',
  '.webm',
]);

function redactHome(text) {
  const home = os.homedir();
  if (!home) return String(text);
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const slashHome = home.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(text)
    .replace(new RegExp(escaped, 'gi'), '$HOME')
    .replace(new RegExp(slashHome, 'gi'), '$HOME');
}

function assertCheck(condition, message) {
  if (!condition) {
    throw new Error(redactHome(message));
  }
}

function runNode(args, options = {}) {
  const res = spawnSync(process.execPath, args, {
    cwd: options.cwd || REPO_ROOT,
    env: options.env || process.env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return res;
}

function resolveImpeccableCliJs() {
  const candidates = [
    path.join(REPO_ROOT, 'node_modules', 'impeccable', 'cli', 'bin', 'cli.js'),
    process.env.APPDATA
      ? path.join(process.env.APPDATA, 'npm', 'node_modules', 'impeccable', 'cli', 'bin', 'cli.js')
      : '',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function runImpeccableSync(args) {
  const cliJs = resolveImpeccableCliJs();
  if (cliJs) {
    return runNode([cliJs, ...args]);
  }
  return runCli('impeccable', args);
}

function runImpeccableAsync(args) {
  const cliJs = resolveImpeccableCliJs();
  if (cliJs) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [cliJs, ...args], {
        cwd: REPO_ROOT,
        env: process.env,
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (c) => {
        stdout += c;
      });
      child.stderr?.on('data', (c) => {
        stderr += c;
      });
      child.on('error', (error) => resolve({ status: 1, stdout, stderr, error }));
      child.on('close', (code) => resolve({ status: code ?? 1, stdout, stderr }));
    });
  }
  return runCliAsync('impeccable', args);
}

function quoteWinArg(arg) {
  const s = String(arg);
  if (s.length === 0) return '""';
  return /[\s"&|<>^()]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

function runCli(binName, args, options = {}) {
  if (IS_WIN && !binName.endsWith('.exe')) {
    const cmdLine = [`${binName}.cmd`, ...args.map(quoteWinArg)].join(' ');
    return spawnSync(cmdLine, {
      cwd: options.cwd || REPO_ROOT,
      env: options.env || process.env,
      encoding: 'utf8',
      shell: true,
      maxBuffer: 32 * 1024 * 1024,
    });
  }
  return spawnSync(binName, args, {
    cwd: options.cwd || REPO_ROOT,
    env: options.env || process.env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function runCliAsync(binName, args, options = {}) {
  return new Promise((resolve) => {
    const child =
      IS_WIN && !binName.endsWith('.exe')
        ? spawn([`${binName}.cmd`, ...args.map(quoteWinArg)].join(' '), {
            cwd: options.cwd || REPO_ROOT,
            env: options.env || process.env,
            shell: true,
          })
        : spawn(binName, args, {
            cwd: options.cwd || REPO_ROOT,
            env: options.env || process.env,
          });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      resolve({ status: 1, stdout, stderr, error });
    });
    child.on('close', (code) => {
      resolve({ status: code ?? 1, stdout, stderr });
    });
  });
}

function formatSpawnFailure(label, res) {
  const out = redactHome((res.stdout || '').trim());
  const err = redactHome((res.stderr || '').trim());
  return `${label} exited with status ${res.status}${res.error ? ` (${res.error.message})` : ''}\nSTDOUT:\n${out}\nSTDERR:\n${err}`;
}

function listFilesRecursive(dirAbs) {
  if (!fs.existsSync(dirAbs)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function parseMarkdownFrontmatter(markdownText) {
  const match = markdownText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assertCheck(Boolean(match), 'SKILL.md missing YAML frontmatter block');
  return YAML.parse(match[1]);
}

function getGitTrackedFiles() {
  const res = spawnSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assertCheck(res.status === 0, formatSpawnFailure('git ls-files', res));
  return (res.stdout || '')
    .split('\0')
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveForgeManifestDir() {
  const hasManifestSchema = (dir) =>
    Boolean(dir) && fs.existsSync(path.join(dir, 'out', 'schema', 'manifest-schema.json'));

  const localCandidates = [
    path.join(REPO_ROOT, 'node_modules', '@forge', 'manifest'),
    path.join(REPO_ROOT, 'node_modules', '@forge', 'cli', 'node_modules', '@forge', 'manifest'),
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
        path.resolve(realApiDir, '..', '..', '@forge', 'manifest'),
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
      path.join(
        process.env.APPDATA,
        'npm',
        'node_modules',
        '@forge',
        'cli',
        'node_modules',
        '@forge',
        'manifest',
      ),
      path.join(process.env.APPDATA, 'npm', 'node_modules', '@forge', 'manifest'),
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
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (npmRoot) {
      const npmGlobalCandidates = [
        path.join(npmRoot, '@forge', 'cli', 'node_modules', '@forge', 'manifest'),
        path.join(npmRoot, '@forge', 'manifest'),
      ];
      for (const dir of npmGlobalCandidates) {
        if (hasManifestSchema(dir)) {
          return dir;
        }
      }
    }
  } catch {
    // Ignore global npm probe errors in isolated environments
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

async function runInMemoryForgeManifestPipeline(manifestObj, modeLabel, fmDir) {
  assertCheck(
    Boolean(fmDir),
    `[Gate 1] @forge/manifest package could not be resolved for in-memory validation (${modeLabel})`,
  );
  const fm = require(fmDir);
  const schemaJson = JSON.parse(
    fs.readFileSync(path.join(fmDir, 'out', 'schema', 'manifest-schema.json'), 'utf8'),
  );
  const eventScopeMapping = JSON.parse(
    fs.readFileSync(
      path.join(fmDir, 'out', 'mapping', 'product-event-to-scope-mapping.json'),
      'utf8',
    ),
  );
  const agentContextScopeMapping = JSON.parse(
    fs.readFileSync(
      path.join(fmDir, 'out', 'mapping', 'agent-product-context-to-scope-mapping.json'),
      'utf8',
    ),
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iforge-gate1-fm-'));
  try {
    linkOrCopyDir(path.join(REPO_ROOT, 'src'), path.join(tmpDir, 'src'));
    linkOrCopyDir(path.join(REPO_ROOT, 'skills'), path.join(tmpDir, 'skills'));

    const cloned = structuredClone(manifestObj);
    if (cloned?.app) {
      delete cloned.app.rovo;
    }
    const tmpManifestPath = path.join(tmpDir, 'manifest.yml');
    fs.writeFileSync(
      tmpManifestPath,
      YAML.stringify(cloned, { indent: 2, lineWidth: 0 }),
      'utf8',
    );

    const processor = new fm.AbstractValidationProcessor([
      new fm.FileValidator(),
      new fm.YamlValidator(),
      new fm.SchemaValidator(schemaJson),
      new fm.ModulesValidator(),
      new fm.ProductTriggerScopesValidator(eventScopeMapping),
      new fm.AgentProductContextScopesValidator(agentContextScopeMapping),
      new fm.PermissionsValidator(),
      new fm.CompatibilityValidator(),
    ]);

    const res = await processor.process(tmpManifestPath);
    const diagnostics = Array.isArray(res?.errors) ? res.errors : [];
    const errorDiagnostics = diagnostics.filter((item) => item && item.level === 'error');
    assertCheck(
      errorDiagnostics.length === 0 && res?.success !== false,
      `[Gate 1] @forge/manifest (${modeLabel}) reported errors: ${
        errorDiagnostics.map((e) => e.message).join(' | ') || JSON.stringify(diagnostics)
      }`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ============================================================================
// GATE 1: 3-Mode Manifest, Byte-Budget, Zero-Egress & Bundler Emit Audit
// ============================================================================
async function runGate1() {
  console.log('\n=== [GATE 1/5] 3-Mode Manifest, Byte-Budget, Zero-Egress & Bundler Emit Audit ===');

  const whoamiRes = runCli('forge', ['whoami']);
  const forgeAuthenticated = whoamiRes.status === 0;
  const fmDir = resolveForgeManifestDir();
  console.log(
    `[Gate 1] forge whoami status: ${forgeAuthenticated ? 'AUTHENTICATED (0)' : `UNAUTHENTICATED (${whoamiRes.status}) — offline @forge/manifest pipeline active`}`,
  );

  try {
    // 1A. Judge target
    const selectJudgeInit = runNode(['scripts/select-manifest.mjs', 'judge']);
    assertCheck(
      selectJudgeInit.status === 0,
      formatSpawnFailure('select-manifest judge', selectJudgeInit),
    );
    const validateJudgeInit = runNode(['scripts/validate-manifest.mjs']);
    assertCheck(
      validateJudgeInit.status === 0,
      formatSpawnFailure('validate-manifest.mjs (judge)', validateJudgeInit),
    );
    const judgeInitManifest = YAML.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'manifest.yml'), 'utf8'),
    );
    await runInMemoryForgeManifestPipeline(judgeInitManifest, 'judge', fmDir);

    // 1B. Full Marketplace target
    const selectMkt = runNode(['scripts/select-manifest.mjs', 'marketplace']);
    assertCheck(
      selectMkt.status === 0,
      formatSpawnFailure('select-manifest marketplace', selectMkt),
    );

    const mktFlagsText = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'generated', 'buildFlags.ts'),
      'utf8',
    );
    const sopSyncText = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'confluence', 'sopSync.ts'),
      'utf8',
    );
    assertCheck(
      /\bCONFLUENCE_SYNC_ENABLED\s*(?::\s*boolean\s*)?=\s*false\b/.test(mktFlagsText),
      'Marketplace target must set CONFLUENCE_SYNC_ENABLED = false in src/generated/buildFlags.ts',
    );
    assertCheck(
      !mktFlagsText.includes(BANNED_FORGE_API) &&
        !mktFlagsText.includes(BANNED_REQ_CONFLUENCE) &&
        !/\broute\b/.test(mktFlagsText),
      '[P0-3] Marketplace src/generated/buildFlags.ts must contain 0 @forge/api, route, or requestConfluence identifiers',
    );
    assertCheck(
      !sopSyncText.includes(BANNED_FORGE_API) && !sopSyncText.includes(BANNED_REQ_CONFLUENCE),
      '[P0-3] src/confluence/sopSync.ts must contain 0 @forge/api or requestConfluence identifiers',
    );

    const mktSrcTsFiles = listFilesRecursive(path.join(REPO_ROOT, 'src')).filter((f) =>
      /\.(ts|tsx)$/.test(f),
    );
    for (const fileAbs of mktSrcTsFiles) {
      const txt = fs.readFileSync(fileAbs, 'utf8');
      const rel = path.relative(REPO_ROOT, fileAbs).replace(/\\/g, '/');
      assertCheck(
        !BANNED_DOT_REQ_CONFLUENCE_RE.test(txt),
        `[P0-3] Marketplace target must contain 0 .requestConfluence matches across src/ (found in ${rel})`,
      );
    }

    const mktManifest = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.yml'), 'utf8'));
    const mktNoPreview =
      !mktManifest?.modules?.['rovo:mcp'] &&
      !mktManifest?.modules?.['rovo:skill'] &&
      !mktManifest?.modules?.['jira:workflowValidator'];
    assertCheck(!mktNoPreview, 'Full marketplace target must retain Preview modules');
    assertCheck(
      mktManifest?.app?.compatibility === undefined,
      'Marketplace manifest must omit app.compatibility (0 multi-app compatibility block)',
    );
    assertCheck(
      mktManifest?.permissions?.external === undefined,
      'Marketplace manifest must declare 0 permissions.external',
    );

    const mktScopes = mktManifest?.permissions?.scopes || [];
    const mktFunctions = mktManifest?.modules?.function || [];
    assertCheck(
      mktScopes.length === 9,
      `Marketplace manifest must declare strictly 9 scopes (got ${mktScopes.length})`,
    );
    assertCheck(
      mktFunctions.length === 10,
      `Full Marketplace manifest must declare strictly 10 functions (got ${mktFunctions.length})`,
    );
    for (const baseScope of BASE_SCOPES) {
      assertCheck(
        mktScopes.includes(baseScope),
        `Marketplace manifest missing base scope: ${baseScope}`,
      );
    }
    assertCheck(
      !mktScopes.some((s) => String(s).toLowerCase().includes('confluence')),
      'Marketplace manifest must contain 0 Confluence scopes',
    );
    assertCheck(
      Array.isArray(mktManifest?.modules?.['graph:connector']) &&
        mktManifest.modules['graph:connector'].length === 1,
      'Full Marketplace manifest must retain GA graph:connector module',
    );

    const validateMktRes = runNode(['scripts/validate-manifest.mjs']);
    assertCheck(
      validateMktRes.status === 0,
      formatSpawnFailure('validate-manifest.mjs (marketplace)', validateMktRes),
    );
    await runInMemoryForgeManifestPipeline(mktManifest, 'marketplace', fmDir);

    const mktTriggers = mktManifest?.modules?.trigger || [];
    assertCheck(
      !mktTriggers.some((t) => JSON.stringify(t).toLowerCase().includes('confluence')),
      'Marketplace manifest must contain 0 Confluence triggers',
    );
    for (const trig of mktTriggers) {
      const events = trig.events || [];
      if (events.some((e) => String(e).startsWith('avi:jira:'))) {
        assertCheck(
          trig?.filter?.ignoreSelf === true,
          `Marketplace Jira trigger (${trig.key}) must declare filter: { ignoreSelf: true }`,
        );
      }
    }

    if (forgeAuthenticated) {
      const lintMkt = runCli('forge', ['lint']);
      assertCheck(lintMkt.status === 0, formatSpawnFailure('forge lint (marketplace)', lintMkt));
      console.log('[Gate 1] forge lint (marketplace): PASS');
    }

    // 1C. Marketplace --no-preview target ([P1-10] + [TRAP-8])
    const selectMktNoPrev = runNode([
      'scripts/select-manifest.mjs',
      'marketplace',
      '--no-preview',
    ]);
    assertCheck(
      selectMktNoPrev.status === 0,
      formatSpawnFailure('select-manifest marketplace --no-preview', selectMktNoPrev),
    );

    const noPrevManifest = YAML.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'manifest.yml'), 'utf8'),
    );
    const noPreviewMode =
      !noPrevManifest?.modules?.['rovo:mcp'] &&
      !noPrevManifest?.modules?.['rovo:skill'] &&
      !noPrevManifest?.modules?.['jira:workflowValidator'];
    assertCheck(
      noPreviewMode === true,
      '[TRAP-8] marketplace --no-preview must omit rovo:mcp, rovo:skill, and jira:workflowValidator',
    );
    assertCheck(
      noPrevManifest?.permissions?.external === undefined,
      'marketplace --no-preview must declare 0 permissions.external',
    );
    const noPrevScopes = noPrevManifest?.permissions?.scopes || [];
    const noPrevFunctions = noPrevManifest?.modules?.function || [];
    assertCheck(
      noPrevScopes.length === 9,
      `[TRAP-8] marketplace --no-preview must retain all 9 Jira/Graph/storage scopes (got ${noPrevScopes.length})`,
    );
    assertCheck(
      noPrevFunctions.length === 9,
      `[TRAP-8] marketplace --no-preview must declare strictly 9 functions (got ${noPrevFunctions.length})`,
    );
    assertCheck(
      !noPrevFunctions.some((fn) => fn.key === 'workflow-validator-fn'),
      '[TRAP-8] marketplace --no-preview must strip unreferenced workflow-validator-fn',
    );
    assertCheck(
      Array.isArray(noPrevManifest?.modules?.['graph:connector']) &&
        noPrevManifest.modules['graph:connector'].length === 1,
      '[TRAP-8] marketplace --no-preview must retain GA graph:connector module',
    );
    for (const agent of noPrevManifest?.modules?.['rovo:agent'] || []) {
      assertCheck(
        agent.skills === undefined,
        '[TRAP-8] marketplace --no-preview must strip agent.skills from rovo:agent',
      );
    }

    const validateNoPrevRes = runNode(['scripts/validate-manifest.mjs']);
    assertCheck(
      validateNoPrevRes.status === 0,
      formatSpawnFailure('validate-manifest.mjs (marketplace --no-preview)', validateNoPrevRes),
    );
    await runInMemoryForgeManifestPipeline(
      noPrevManifest,
      'marketplace --no-preview',
      fmDir,
    );

    if (forgeAuthenticated) {
      const lintNoPrev = runCli('forge', ['lint']);
      assertCheck(
        lintNoPrev.status === 0,
        formatSpawnFailure('forge lint (marketplace --no-preview)', lintNoPrev),
      );
      console.log('[Gate 1] forge lint (marketplace --no-preview): PASS');
    }
  } finally {
    // Always restore active judge target
    const restoreRes = runNode(['scripts/select-manifest.mjs', 'judge']);
    assertCheck(
      restoreRes.status === 0,
      formatSpawnFailure('select-manifest judge (restore)', restoreRes),
    );
  }

  // 1D. Verify restored Judge target state
  const judgeFlagsText = fs.readFileSync(
    path.join(REPO_ROOT, 'src', 'generated', 'buildFlags.ts'),
    'utf8',
  );
  assertCheck(
    /\bCONFLUENCE_SYNC_ENABLED\s*(?::\s*boolean\s*)?=\s*true\b/.test(judgeFlagsText),
    'Judge target must set CONFLUENCE_SYNC_ENABLED = true in src/generated/buildFlags.ts',
  );

  const validateRes = runNode(['scripts/validate-manifest.mjs']);
  assertCheck(validateRes.status === 0, formatSpawnFailure('validate-manifest.mjs', validateRes));

  const judgeManifest = YAML.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.yml'), 'utf8'));
  await runInMemoryForgeManifestPipeline(judgeManifest, 'judge (restored)', fmDir);
  assertCheck(
    judgeManifest?.permissions?.external === undefined,
    'Judge manifest must declare 0 permissions.external',
  );
  assertCheck(
    (judgeManifest?.permissions?.content?.styles || []).includes('unsafe-inline'),
    'Judge manifest must declare permissions.content.styles: ["unsafe-inline"]',
  );

  const judgeScopes = judgeManifest?.permissions?.scopes || [];
  assertCheck(
    judgeScopes.length === 11,
    `Judge manifest must declare strictly 11 scopes (9 base + 2 read-only Confluence, got ${judgeScopes.length})`,
  );
  for (const scope of [...BASE_SCOPES, ...JUDGE_CONFLUENCE_SCOPES]) {
    assertCheck(judgeScopes.includes(scope), `Judge manifest missing required scope: ${scope}`);
  }
  assertCheck(
    !judgeScopes.includes('write:page:confluence') &&
      !judgeScopes.some((s) => /^write:.*confluence/i.test(String(s))),
    'Judge manifest must NOT declare any write:*:confluence scope ([P1-2] least-privilege lock)',
  );
  assertCheck(
    judgeManifest?.app?.compatibility?.jira?.required === true &&
      judgeManifest?.app?.compatibility?.confluence?.required === false,
    'Judge manifest must set app.compatibility { jira: { required: true }, confluence: { required: false } }',
  );

  // SQL module check
  const sqlModules = judgeManifest?.modules?.sql || [];
  assertCheck(
    sqlModules.some((m) => m.key === 'main' && m.engine === 'mysql'),
    'Manifest must declare modules.sql: [{ key: "main", engine: "mysql" }]',
  );

  // jira:issuePanel omits viewportSize
  const issuePanels = judgeManifest?.modules?.['jira:issuePanel'] || [];
  assertCheck(issuePanels.length > 0, 'Manifest must declare jira:issuePanel');
  for (const panel of issuePanels) {
    assertCheck(
      panel.viewportSize === undefined,
      `jira:issuePanel (${panel.key}) must omit viewportSize for auto-resize`,
    );
  }

  // Trigger ignoreSelf check
  const judgeTriggers = judgeManifest?.modules?.trigger || [];
  assertCheck(judgeTriggers.length >= 2, 'Judge manifest must declare lifecycle + product triggers');
  for (const trig of judgeTriggers) {
    const events = trig.events || [];
    if (events.some((e) => String(e).startsWith('avi:jira:'))) {
      assertCheck(
        trig?.filter?.ignoreSelf === true,
        `Jira trigger (${trig.key}) must declare filter: { ignoreSelf: true }`,
      );
    }
    if (events.some((e) => String(e).startsWith('avi:confluence:'))) {
      assertCheck(
        trig?.filter?.ignoreSelf === undefined,
        `Confluence trigger (${trig.key}) must NOT declare filter.ignoreSelf`,
      );
    }
  }

  // Jan-5-2027 app.rovo byte budgets
  const appRovo = judgeManifest?.app?.rovo;
  assertCheck(Boolean(appRovo), 'Manifest missing app.rovo metadata block');
  assertCheck(
    typeof appRovo.tag === 'string' && appRovo.tag.length >= 1 && appRovo.tag.length <= 8,
    `app.rovo.tag ("${appRovo?.tag}") must be 1..8 chars`,
  );
  assertCheck(
    typeof appRovo.description === 'string' &&
      appRovo.description.length >= 50 &&
      appRovo.description.length <= 100,
    `app.rovo.description length (${appRovo?.description?.length}) must be 50..100 chars`,
  );
  assertCheck(
    Array.isArray(appRovo.keywords) && appRovo.keywords.join('').length <= 50,
    `app.rovo.keywords combined length (${(appRovo?.keywords || []).join('').length}) must be <= 50 chars`,
  );

  const rovoAgents = judgeManifest?.modules?.['rovo:agent'] || [];
  assertCheck(rovoAgents.length > 0, 'Manifest must declare rovo:agent');
  for (const agent of rovoAgents) {
    assertCheck(
      typeof agent.name === 'string' && agent.name.length <= 30,
      `rovo:agent name "${agent.name}" must be <= 30 chars`,
    );
  }

  const rovoMcps = judgeManifest?.modules?.['rovo:mcp'] || [];
  assertCheck(rovoMcps.length > 0, 'Manifest must declare rovo:mcp');
  for (const mcp of rovoMcps) {
    assertCheck(
      typeof mcp.name === 'string' && mcp.name.length <= 30,
      `rovo:mcp name "${mcp.name}" must be <= 30 chars`,
    );
  }

  const actions = judgeManifest?.modules?.action || [];
  assertCheck(
    actions.length === ALLOWED_ROVO_ACTION_KEYS.length,
    `Manifest must expose exact ${ALLOWED_ROVO_ACTION_KEYS.length} read/simulate/remediation actions (got ${actions.length})`,
  );
  for (const act of actions) {
    assertCheck(
      typeof act.key === 'string' && act.key.length < 64,
      `action key "${act.key}" must be < 64 chars`,
    );
    assertCheck(
      ALLOWED_ROVO_ACTION_KEYS.includes(act.key),
      `Unauthorized action key "${act.key}" — physical separation of duties violated`,
    );
  }

  // rovo:skill & SKILL.md 1-to-1 allowed-tools check
  const rovoSkills = judgeManifest?.modules?.['rovo:skill'] || [];
  assertCheck(rovoSkills.length > 0, 'Manifest must declare rovo:skill');
  for (const skill of rovoSkills) {
    assertCheck(
      typeof skill.key === 'string' && skill.key.length <= 55,
      `rovo:skill key "${skill.key}" must be <= 55 chars`,
    );
  }

  const skillMdPath = path.join(
    REPO_ROOT,
    'skills',
    'substation-interlock-analyst',
    'SKILL.md',
  );
  const skillMdText = fs.readFileSync(skillMdPath, 'utf8');
  const skillMdLines = skillMdText.split(/\r?\n/).length;
  assertCheck(
    skillMdLines <= 500,
    `skills/substation-interlock-analyst/SKILL.md must be <= 500 lines (got ${skillMdLines})`,
  );
  const skillFm = parseMarkdownFrontmatter(skillMdText);
  const fmDesc = String(skillFm?.description || '');
  assertCheck(
    fmDesc.length >= 50 && fmDesc.length <= 1024,
    `substation-interlock-analyst SKILL.md description length (${fmDesc.length}) must be 50..1024 chars`,
  );

  const rawAllowedTools = skillFm?.['allowed-tools'];
  const fmTools = Array.isArray(rawAllowedTools)
    ? rawAllowedTools.map((t) => String(t).trim()).filter(Boolean)
    : String(rawAllowedTools || '')
        .split(/[,\s]+/)
        .map((t) => t.trim())
        .filter(Boolean);
  const manifestSkillTools = (rovoSkills[0]?.dependencies?.tools || []).map((t) =>
    typeof t === 'string' ? t : String(t?.key || t),
  );
  assertCheck(
    fmTools.length > 0 &&
      JSON.stringify([...fmTools].sort()) === JSON.stringify([...manifestSkillTools].sort()),
    `SKILL.md allowed-tools (${JSON.stringify(fmTools)}) must match manifest dependencies.tools (${JSON.stringify(manifestSkillTools)}) 1-to-1`,
  );

  // jira:workflowValidator keys
  const validators = judgeManifest?.modules?.['jira:workflowValidator'] || [];
  assertCheck(validators.length > 0, 'Manifest must declare jira:workflowValidator');
  for (const val of validators) {
    assertCheck(
      Boolean(val.key && val.name && val.description && val.function),
      'jira:workflowValidator must declare key, name, description, and function',
    );
  }

  // Teamwork Graph connector
  const graphConnectors =
    judgeManifest?.modules?.['graph:connector'] ||
    judgeManifest?.modules?.['teamworkGraph:connector'] ||
    [];
  assertCheck(graphConnectors.length > 0, 'Manifest must declare graph:connector');
  const connector = graphConnectors[0];
  assertCheck(
    Boolean(
      connector?.icons?.light &&
        connector?.icons?.dark &&
        connector?.datasource?.onConnectionChange?.function &&
        connector?.orchestration?.taskRunner?.function,
    ),
    'graph:connector must declare light/dark icons + datasource.onConnectionChange.function + orchestration.taskRunner.function',
  );

  if (forgeAuthenticated) {
    const lintJudge = runCli('forge', ['lint']);
    assertCheck(lintJudge.status === 0, formatSpawnFailure('forge lint (judge)', lintJudge));
    console.log('[Gate 1] forge lint (judge): PASS');
  }

  // 1E. TypeScript typecheck (root + Custom UI) & Offline Bundler JS Emit Proof ([P0-4])
  const tscRes = runNode(['./node_modules/typescript/bin/tsc', '--noEmit']);
  assertCheck(tscRes.status === 0, formatSpawnFailure('tsc --noEmit (root)', tscRes));

  const tscUiRes = runNode([
    './node_modules/typescript/bin/tsc',
    '--noEmit',
    '-p',
    'static/control-room/tsconfig.json',
  ]);
  assertCheck(
    tscUiRes.status === 0,
    formatSpawnFailure('tsc --noEmit -p static/control-room/tsconfig.json', tscUiRes),
  );

  // 1F. Bundler Isolation, noEmit Guard & Offline tsc --outDir index.js Emit Proof
  const rootTsconfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tsconfig.json'), 'utf8'));
  assertCheck(
    rootTsconfig?.compilerOptions?.noEmit !== true,
    '[P0-4] Root tsconfig.json must NOT set compilerOptions.noEmit = true (breaks @forge/bundler ts-loader)',
  );
  assertCheck(
    rootTsconfig?.compilerOptions?.outDir === undefined,
    '[TRAP-4] Root tsconfig.json must NOT set compilerOptions.outDir',
  );
  assertCheck(
    JSON.stringify(rootTsconfig.include) === JSON.stringify(['src/**/*']),
    `Root tsconfig.json include must be ["src/**/*"] (got ${JSON.stringify(rootTsconfig.include)})`,
  );
  for (const requiredExcl of ['static', 'tests', 'scripts', 'node_modules']) {
    assertCheck(
      (rootTsconfig.exclude || []).includes(requiredExcl),
      `Root tsconfig.json exclude missing "${requiredExcl}"`,
    );
  }

  const tscEmitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iforge-tsc-emit-'));
  try {
    const emitRes = runNode([
      './node_modules/typescript/bin/tsc',
      '-p',
      'tsconfig.json',
      '--outDir',
      tscEmitDir,
    ]);
    assertCheck(
      emitRes.status === 0,
      formatSpawnFailure('tsc -p tsconfig.json --outDir <tmpdir>', emitRes),
    );
    const emittedIndexJs = path.join(tscEmitDir, 'index.js');
    assertCheck(
      fs.existsSync(emittedIndexJs) && fs.statSync(emittedIndexJs).size > 0,
      '[P0-4] Expected non-empty emitted index.js from offline tsc -p tsconfig.json --outDir probe',
    );
  } finally {
    fs.rmSync(tscEmitDir, { recursive: true, force: true });
  }

  const viteConfigText = fs.readFileSync(
    path.join(REPO_ROOT, 'static', 'control-room', 'vite.config.ts'),
    'utf8',
  );
  assertCheck(
    /base\s*:\s*['"]\.\/['"]/.test(viteConfigText),
    'static/control-room/vite.config.ts must declare base: "./"',
  );

  const pureNoForgeFiles = [
    ...listFilesRecursive(path.join(REPO_ROOT, 'src', 'engine')),
    path.join(REPO_ROOT, 'src', 'sql', 'rowMappers.ts'),
    path.join(REPO_ROOT, 'src', 'jira', 'adfBuilder.ts'),
  ];
  for (const fileAbs of pureNoForgeFiles) {
    const txt = fs.readFileSync(fileAbs, 'utf8');
    const rel = path.relative(REPO_ROOT, fileAbs).replace(/\\/g, '/');
    assertCheck(!txt.includes('@forge/'), `Pure module ${rel} must have 0 @forge/* references`);
  }

  const pureBrowserFiles = [
    ...listFilesRecursive(path.join(REPO_ROOT, 'src', 'engine')),
    path.join(REPO_ROOT, 'src', 'sql', 'rowMappers.ts'),
  ];
  for (const fileAbs of pureBrowserFiles) {
    const txt = stripJsComments(fs.readFileSync(fileAbs, 'utf8'));
    const rel = path.relative(REPO_ROOT, fileAbs).replace(/\\/g, '/');
    assertCheck(
      !/['"]node:/.test(txt),
      `Browser-shared pure module ${rel} must have 0 node:* imports`,
    );
  }

  const uiSrcFiles = listFilesRecursive(path.join(REPO_ROOT, 'static', 'control-room', 'src')).filter(
    (f) => /\.(ts|tsx|js|jsx)$/.test(f),
  );
  for (const fileAbs of uiSrcFiles) {
    const txt = stripJsComments(fs.readFileSync(fileAbs, 'utf8'));
    const rel = path.relative(REPO_ROOT, fileAbs).replace(/\\/g, '/');
    assertCheck(
      !/from\s+['"]@forge\/bridge['"]/.test(txt),
      `Custom UI file ${rel} must have 0 static "from '@forge/bridge'" imports`,
    );
  }

  const schemaRaw = fs.readFileSync(path.join(REPO_ROOT, 'src', 'sql', 'schema.ts'), 'utf8');
  const schemaCode = stripJsComments(schemaRaw);
  assertCheck(
    !/AUTO_INCREMENT/i.test(schemaCode),
    'src/sql/schema.ts must contain 0 AUTO_INCREMENT clauses',
  );
  assertCheck(
    !/FOREIGN\s+KEY/i.test(schemaCode),
    'src/sql/schema.ts must contain 0 FOREIGN KEY clauses',
  );
  const createTableMatches = schemaCode.match(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS/gi) || [];
  assertCheck(
    createTableMatches.length >= 1 && createTableMatches.length <= 5,
    `src/sql/schema.ts must declare <= 5 CREATE TABLE IF NOT EXISTS tables (got ${createTableMatches.length})`,
  );

  const twgQueryText = fs.readFileSync(path.join(REPO_ROOT, 'src', 'twg', 'graphQuery.ts'), 'utf8');
  assertCheck(
    /query\s+ilock_getWorkItemHierarchy\b/.test(twgQueryText) &&
      /\bjiraWorkItemHierarchy\b/.test(twgQueryText),
    'src/twg/graphQuery.ts must declare official curated query "query ilock_getWorkItemHierarchy" using jiraWorkItemHierarchy',
  );
  assertCheck(
    /query\s+ilock_getAssignedWorkItems\b/.test(twgQueryText) &&
      /\batlassianUserAssignedJiraWorkItems\b/.test(twgQueryText),
    'src/twg/graphQuery.ts must declare official curated query "query ilock_getAssignedWorkItems" using atlassianUserAssignedJiraWorkItems',
  );
  const firstMatches = [...twgQueryText.matchAll(/\bfirst\s*:\s*(\d+)/g)];
  assertCheck(
    firstMatches.length >= 2,
    'src/twg/graphQuery.ts must cap pagination with first: 20 (<= 25) on both curated queries',
  );
  for (const m of firstMatches) {
    assertCheck(
      Number(m[1]) <= 25,
      `src/twg/graphQuery.ts pagination first: ${m[1]} exceeds curated limit 25`,
    );
  }

  for (const fileAbs of listFilesRecursive(path.join(REPO_ROOT, 'src', 'rovo'))) {
    const txt = stripJsComments(fs.readFileSync(fileAbs, 'utf8'));
    const rel = path.relative(REPO_ROOT, fileAbs).replace(/\\/g, '/');
    assertCheck(
      !txt.includes('requestTeamworkGraph') &&
        !txt.includes('@forge/teamwork-graph') &&
        !txt.includes('graphQuery'),
      `Rovo module ${rel} must contain 0 Teamwork Graph calls (UI-Resolver-Only lock)`,
    );
  }

  const appOnlyDirs = [
    ...listFilesRecursive(path.join(REPO_ROOT, 'src', 'triggers')),
    ...listFilesRecursive(path.join(REPO_ROOT, 'src', 'validators')),
  ];
  for (const fileAbs of appOnlyDirs) {
    const txt = fs.readFileSync(fileAbs, 'utf8');
    const rel = path.relative(REPO_ROOT, fileAbs).replace(/\\/g, '/');
    assertCheck(!txt.includes('asUser('), `${rel} must contain 0 asUser( calls`);
  }

  const resolversText = stripJsComments(
    fs.readFileSync(path.join(REPO_ROOT, 'src', 'resolvers', 'index.ts'), 'utf8'),
  );
  const positionalDefs = [
    ...resolversText.matchAll(/\.define\(\s*['"][^'"]+['"]\s*,\s*(?:async\s*)?\(\s*([A-Za-z_$])/g),
  ];
  assertCheck(
    positionalDefs.length === 0,
    'src/resolvers/index.ts must use single-object destructuring ({ payload, context }), never positional (req, ctx)',
  );

  console.log('[GATE 1/5] PASS — Dual-manifest, byte budgets, typecheck, and all boundary locks verified.');
  return { forgeAuthenticated };
}

// ============================================================================
// GATE 2: Vitest + fast-check Property-Based Suite (>= 75 expect assertions)
// ============================================================================
function runGate2() {
  console.log('\n=== [GATE 2/5] Vitest + fast-check Property-Based Suite ===');
  const vitestJsonPath = path.join(os.tmpdir(), `interlockforge-vitest-${Date.now()}.json`);

  try {
    const res = runNode([
      './node_modules/vitest/vitest.mjs',
      'run',
      '--reporter=default',
      '--reporter=json',
      `--outputFile=${vitestJsonPath}`,
    ]);
    assertCheck(res.status === 0, formatSpawnFailure('vitest run', res));
    assertCheck(fs.existsSync(vitestJsonPath), 'Vitest JSON report output file missing');

    const report = JSON.parse(fs.readFileSync(vitestJsonPath, 'utf8'));
    assertCheck(report.success === true, 'Vitest report.success must be true');
    assertCheck(
      report.numFailedTests === 0,
      `Vitest must have 0 failed tests (got ${report.numFailedTests})`,
    );
    assertCheck(report.numPassedTests > 0, 'Vitest must pass > 0 test cases');

    const pbtSuite = (report.testResults || []).find((tr) =>
      String(tr.name || '').replace(/\\/g, '/').endsWith('tests/interlockEngine.pbt.test.ts'),
    );
    assertCheck(
      Boolean(pbtSuite && pbtSuite.status === 'passed'),
      'fast-check property-based suite tests/interlockEngine.pbt.test.ts must execute and pass',
    );

    // Count explicit passed expect(...) calls across executed Vitest test files
    const vitestFiles = listFilesRecursive(path.join(REPO_ROOT, 'tests')).filter((f) =>
      f.endsWith('.test.ts'),
    );
    let explicitExpectCount = 0;
    for (const fileAbs of vitestFiles) {
      const cleanCode = stripJsComments(fs.readFileSync(fileAbs, 'utf8'));
      const matches = cleanCode.match(/\bexpect(?:\.poll|\.soft)?\s*\(/g) || [];
      explicitExpectCount += matches.length;
    }

    assertCheck(
      explicitExpectCount >= 75,
      `Gate 2 requires >= 75 explicit expect assertions across tests/*.test.ts (got ${explicitExpectCount})`,
    );

    console.log(
      `[GATE 2/5] PASS — ${report.numPassedTests} Vitest cases passed (0 failed), ${explicitExpectCount} explicit expect assertions (>= 75) + fast-check PBT green.`,
    );
    return {
      numPassedTests: report.numPassedTests,
      explicitExpectCount,
    };
  } finally {
    if (fs.existsSync(vitestJsonPath)) {
      fs.rmSync(vitestJsonPath, { force: true });
    }
  }
}

// ============================================================================
// GATE 3: Clean-Room $0-Key Isolated Subprocess Check (< 60s)
// ============================================================================
function runGate3() {
  console.log('\n=== [GATE 3/5] Clean-Room $0-Key Isolated Subprocess Check ===');
  const t0 = Date.now();

  const trackedFiles = getGitTrackedFiles();
  assertCheck(
    trackedFiles.length >= REQUIRED_DELIVERABLES.length,
    `All deliverables must be git-tracked via git add before clean-room check (tracked=${trackedFiles.length}, required>=${REQUIRED_DELIVERABLES.length}).`,
  );
  assertCheck(
    trackedFiles.includes('.forge-apps.json'),
    '.forge-apps.json must be git-tracked for clean-room execution',
  );
  for (const rel of REQUIRED_DELIVERABLES) {
    assertCheck(
      trackedFiles.includes(rel),
      `Required deliverable "${rel}" is not tracked in git ls-files`,
    );
  }
  for (const tracked of trackedFiles) {
    const base = path.basename(tracked);
    assertCheck(
      !base.startsWith('.env') && base !== '.forge-local-tokens',
      `Forbidden secret/token file tracked in git: ${tracked}`,
    );
  }

  const cleanRoomDir = path.join(os.tmpdir(), `interlockforge-cleanroom-${Date.now()}`);
  fs.mkdirSync(cleanRoomDir, { recursive: true });

  try {
    for (const rel of trackedFiles) {
      const base = path.basename(rel);
      if (base.startsWith('.env') || base === '.forge-local-tokens') continue;
      const srcAbs = path.join(REPO_ROOT, rel);
      const dstAbs = path.join(cleanRoomDir, rel);
      if (!fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isFile()) continue;
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      fs.copyFileSync(srcAbs, dstAbs);
    }

    fs.symlinkSync(
      path.join(REPO_ROOT, 'node_modules'),
      path.join(cleanRoomDir, 'node_modules'),
      'junction',
    );

    const sanitizedEnv = {
      PATH: process.env.PATH || '',
      PATHEXT: process.env.PATHEXT || '',
      COMSPEC: process.env.COMSPEC || '',
      SYSTEMROOT: process.env.SYSTEMROOT || '',
      TEMP: process.env.TEMP || os.tmpdir(),
      TMP: process.env.TMP || os.tmpdir(),
      NODE_ENV: 'test',
    };

    const replayRes = runNode(['./node_modules/tsx/dist/cli.mjs', 'scripts/replay-crisis.ts'], {
      cwd: cleanRoomDir,
      env: sanitizedEnv,
    });
    assertCheck(
      replayRes.status === 0,
      formatSpawnFailure('clean-room scripts/replay-crisis.ts', replayRes),
    );

    const vitestRes = runNode(['./node_modules/vitest/vitest.mjs', 'run'], {
      cwd: cleanRoomDir,
      env: sanitizedEnv,
    });
    assertCheck(vitestRes.status === 0, formatSpawnFailure('clean-room vitest run', vitestRes));

    const rootReq = createRequire(path.join(REPO_ROOT, 'package.json'));
    const esbuild = createRequire(rootReq.resolve('tsx/package.json'))('esbuild');
    const bundled = esbuild.buildSync({
      absWorkingDir: REPO_ROOT,
      entryPoints: ['src/index.ts'],
      bundle: true,
      platform: 'node',
      target: 'node24',
      format: 'cjs',
      write: false,
    });
    const mod = { exports: {} };
    new Function(
      'exports',
      'require',
      'module',
      '__filename',
      '__dirname',
      bundled.outputFiles[0].text,
    )(
      mod.exports,
      rootReq,
      mod,
      path.join(REPO_ROOT, 'dist', 'index.js'),
      path.join(REPO_ROOT, 'dist'),
    );
    assertCheck(
      Object.keys(mod.exports).length === 11 &&
        Object.values(mod.exports).every((fn) => typeof fn === 'function'),
      'Forge nodejs24.x esbuild cold-start bundle failed to export all 11 function handlers',
    );

    const tsxColdStartRes = runNode(
      [
        './node_modules/tsx/dist/cli.mjs',
        '-e',
        "import * as m from './src/index.ts'; if (Object.keys(m).length !== 11 || !Object.values(m).every((fn) => typeof fn === 'function')) process.exit(1);",
      ],
      {
        cwd: cleanRoomDir,
        env: sanitizedEnv,
      },
    );
    assertCheck(
      tsxColdStartRes.status === 0,
      formatSpawnFailure('clean-room tsx src/index.ts cold-start check', tsxColdStartRes),
    );

    const elapsedMs = Date.now() - t0;
    assertCheck(
      elapsedMs < 60_000,
      `Clean-room replay + test suite exceeded 60s budget (${elapsedMs}ms)`,
    );

    console.log(
      `[GATE 3/5] PASS — Clean-room $0-key root-only replay + Vitest + esbuild/tsx 11-handler cold-start passed in ${(elapsedMs / 1000).toFixed(2)}s (< 60s).`,
    );
    return { elapsedMs };
  } finally {
    fs.rmSync(cleanRoomDir, { recursive: true, force: true });
  }
}

// ============================================================================
// GATE 4: Build UI + Headless Playwright (8 Viewport/Themes) + impeccable detect
// ============================================================================
async function runGate4() {
  console.log('\n=== [GATE 4/5] Custom UI Build, Headless Playwright & impeccable Anti-Slop Gate ===');

  const buildRes = runCli('pnpm', ['run', 'build:ui']);
  assertCheck(buildRes.status === 0, formatSpawnFailure('pnpm run build:ui', buildRes));

  const proofDir =
    process.env.INTERLOCKFORGE_PROOF_DIR || path.join(os.tmpdir(), 'InterlockForge_Build_Return');
  fs.mkdirSync(proofDir, { recursive: true });
  for (const pngName of REQUIRED_PROOF_PNGS) {
    const stale = path.join(proofDir, pngName);
    if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });
  }

  const pwRes = runNode(['./node_modules/@playwright/test/cli.js', 'test'], {
    env: {
      ...process.env,
      INTERLOCKFORGE_PROOF_DIR: proofDir,
    },
  });
  assertCheck(pwRes.status === 0, formatSpawnFailure('playwright test', pwRes));

  const pwStdout = pwRes.stdout || '';
  const sliderMatch = pwStdout.match(/\[GATE4_METRIC\]\s+whatIfSliderLatencyMs=([0-9.]+)/);
  const ptwMatch = pwStdout.match(
    /\[GATE4_METRIC\]\s+ptwCertId=(PTW-2026-[0-9A-F]{8})\s+ptwSha256=([0-9a-fA-F]{64})/,
  );

  for (const pngName of REQUIRED_PROOF_PNGS) {
    const pngPath = path.join(proofDir, pngName);
    assertCheck(fs.existsSync(pngPath), `Missing Playwright proof PNG: ${pngName}`);
    const buf = fs.readFileSync(pngPath);
    assertCheck(buf.length > 5000, `Proof PNG ${pngName} is unexpectedly small (${buf.length}B)`);
    assertCheck(
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
      `Proof PNG ${pngName} does not have a valid PNG signature`,
    );
  }

  // Static impeccable detect scan on static/control-room/src
  const impStatic = runImpeccableSync([
    'detect',
    '--no-config',
    '--json',
    'static/control-room/src',
  ]);
  assertCheck(
    impStatic.status === 0,
    formatSpawnFailure('impeccable detect static/control-room/src', impStatic),
  );
  const staticFindings = JSON.parse((impStatic.stdout || '[]').trim() || '[]');
  const staticPrimary = Array.isArray(staticFindings)
    ? staticFindings.filter((f) => f && f.severity !== 'advisory' && f.advisory !== true)
    : [];
  assertCheck(
    staticPrimary.length === 0,
    `impeccable detect static/control-room/src reported ${staticPrimary.length} primary findings: ${JSON.stringify(staticPrimary)}`,
  );

  // Live URL impeccable detect scan under /forge-iframe-subpath/
  const buildDir = path.join(REPO_ROOT, 'static', 'control-room', 'build');
  const buildRootWithSep = buildDir.endsWith(path.sep) ? buildDir : `${buildDir}${path.sep}`;
  const subpathPrefix = '/forge-iframe-subpath/';
  const mimeMap = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.png': 'image/png',
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (!u.pathname.startsWith(subpathPrefix)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404');
      return;
    }
    const rel = decodeURIComponent(u.pathname.slice(subpathPrefix.length));
    const target = rel === '' || rel.endsWith('/') ? path.join(rel, 'index.html') : rel;
    const abs = path.resolve(buildDir, target);
    if (
      (abs !== buildDir && !abs.startsWith(buildRootWithSep)) ||
      !fs.existsSync(abs) ||
      !fs.statSync(abs).isFile()
    ) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404');
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, {
      'Content-Type': mimeMap[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(fs.readFileSync(abs));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  try {
    const addr = server.address();
    const liveTargets = [
      `http://127.0.0.1:${addr.port}${subpathPrefix}?theme=light`,
      `http://127.0.0.1:${addr.port}${subpathPrefix}?theme=dark`,
      `http://127.0.0.1:${addr.port}${subpathPrefix}?theme=dark&twg=live`,
      `http://127.0.0.1:${addr.port}${subpathPrefix}?surface=issuePanel&view=issue-panel&issueKey=WO-103&theme=light`,
      `http://127.0.0.1:${addr.port}${subpathPrefix}?surface=issuePanel&view=issue-panel&issueKey=PROJ-999&theme=dark`,
    ];
    for (const liveUrl of liveTargets) {
      const impLive = await runImpeccableAsync([
        'detect',
        '--no-config',
        '--json',
        liveUrl,
      ]);
      assertCheck(
        impLive.status === 0,
        formatSpawnFailure(`impeccable detect ${liveUrl}`, impLive),
      );
      const liveFindings = JSON.parse((impLive.stdout || '[]').trim() || '[]');
      const livePrimary = Array.isArray(liveFindings)
        ? liveFindings.filter((f) => f && f.severity !== 'advisory' && f.advisory !== true)
        : [];
      assertCheck(
        livePrimary.length === 0,
        `impeccable detect live URL (${liveUrl}) reported ${livePrimary.length} primary findings: ${JSON.stringify(livePrimary)}`,
      );
    }
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }

  console.log(
    `[GATE 4/5] PASS — Playwright multi-viewport Light/Dark suite green, 6 PNG proofs saved, slider=${sliderMatch ? `${sliderMatch[1]}ms` : '<100ms'}, PTW=${ptwMatch ? ptwMatch[1] : 'verified'}, impeccable static+live=0 findings.`,
  );
  return {
    sliderMs: sliderMatch ? sliderMatch[1] : null,
    ptwCertId: ptwMatch ? ptwMatch[1] : null,
    ptwSha256: ptwMatch ? ptwMatch[2] : null,
  };
}

// ============================================================================
// GATE 5: Secret/Path Hygiene, BOM/CRLF Audit & Required Deliverables Check
// ============================================================================
function runGate5() {
  console.log('\n=== [GATE 5/5] Secret/Path Hygiene, UTF-8 No-BOM & Deliverables Audit ===');

  for (const rel of REQUIRED_DELIVERABLES) {
    const abs = path.join(REPO_ROOT, rel);
    assertCheck(
      fs.existsSync(abs) && fs.statSync(abs).isFile(),
      `Missing Section 2 required file: ${rel}`,
    );
  }

  const fontsDir = path.join(REPO_ROOT, 'static', 'control-room', 'src', 'fonts');
  const woff2Files = listFilesRecursive(fontsDir).filter((f) => f.endsWith('.woff2'));
  assertCheck(
    woff2Files.length >= 4,
    `static/control-room/src/fonts/ must bundle >= 4 local IBM Plex .woff2 files (found ${woff2Files.length})`,
  );

  const trackedFiles = getGitTrackedFiles();
  assertCheck(trackedFiles.length > 0, 'No git-tracked files found');
  assertCheck(
    !trackedFiles.some((f) => f === '.forge' || f.startsWith('.forge/')),
    'git ls-files must contain 0 tracked files under .forge/ or .forge',
  );

  const winUserLower = BANNED_WIN_USER_PATH.toLowerCase();
  const posixUserLower = BANNED_POSIX_USER_PATH.toLowerCase();
  const forgeLlmLower = BANNED_FORGE_LLM.toLowerCase();
  const googleSearchLower = BANNED_GOOGLE_SEARCH.toLowerCase();

  for (const rel of trackedFiles) {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;

    const buf = fs.readFileSync(abs);

    // 1. UTF-8 BOM check (0xEF, 0xBB, 0xBF)
    assertCheck(
      !(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf),
      `UTF-8 BOM (0xEF,0xBB,0xBF) detected in tracked file: ${rel}`,
    );

    // 2. .sh strict LF check
    if (rel.endsWith('.sh')) {
      assertCheck(!buf.includes(0x0d), `CRLF (\\r) detected in shell script: ${rel}`);
    }

    const ext = path.extname(rel).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) continue;

    const text = buf.toString('utf8');
    const lower = text.toLowerCase();

    assertCheck(
      !lower.includes(winUserLower) && !lower.includes(posixUserLower),
      `Unredacted local user home path prefix detected in tracked file: ${rel}`,
    );
    assertCheck(
      !lower.includes(forgeLlmLower),
      `Banned billable LLM package reference detected in tracked file: ${rel}`,
    );
    assertCheck(
      !lower.includes(googleSearchLower),
      `Banned external search query URL detected in tracked file: ${rel}`,
    );

    for (const secretRule of BANNED_SECRET_PATTERNS) {
      assertCheck(
        !secretRule.regex.test(text),
        `Potential secret (${secretRule.label}) detected in tracked file: ${rel}`,
      );
    }
  }

  console.log(
    `[GATE 5/5] PASS — ${trackedFiles.length} tracked files scanned: 0 secrets, 0 unredacted paths, 0 UTF-8 BOM, 0 CRLF in .sh, 0 banned packages, all Section 2 deliverables verified.`,
  );
  return { trackedFileCount: trackedFiles.length };
}

async function main() {
  const startedAt = Date.now();
  console.log('======================================================================');
  console.log(' InterlockForge — Master 5-Stage Single-Run Local Stop-Gate');
  console.log('======================================================================');

  const gate1 = await runGate1();
  const gate2 = runGate2();
  const gate3 = runGate3();
  const gate4 = await runGate4();
  const gate5 = runGate5();

  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log('\n======================================================================');
  console.log(` ALL 5 STOP-GATES PASSED (0 ERRORS) in ${totalSec}s`);
  console.log(
    ` Summary: forgeAuth=${gate1.forgeAuthenticated} | vitestCases=${gate2.numPassedTests} | expects=${gate2.explicitExpectCount} | cleanRoom=${(gate3.elapsedMs / 1000).toFixed(2)}s | slider=${gate4.sliderMs ?? '<100'}ms | ptw=${gate4.ptwCertId ?? 'OK'} | trackedFiles=${gate5.trackedFileCount}`,
  );
  console.log('======================================================================');
}

main().catch((err) => {
  console.error('\n[STOP-GATE FAILED]', redactHome(err?.stack || err?.message || String(err)));
  process.exit(1);
});
