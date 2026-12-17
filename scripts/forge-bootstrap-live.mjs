import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const SELECT_SCRIPT = path.join(repoRoot, 'scripts', 'select-manifest.mjs');
const VALIDATE_SCRIPT = path.join(repoRoot, 'scripts', 'validate-manifest.mjs');
const isWin = process.platform === 'win32';

function parseCliFlagValue(argv, flagName) {
  const eqPrefix = `${flagName}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(eqPrefix)) {
      return arg.slice(eqPrefix.length).trim();
    }
    if (arg === flagName && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      return argv[i + 1].trim();
    }
  }
  return '';
}

function quoteWinCmdArg(arg) {
  const str = String(arg);
  if (str.length === 0) return '""';
  if (!/[\s"&|<>^()%]/.test(str)) return str;
  return `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function resolveForgeCliEntryJs() {
  const candidates = [
    path.join(repoRoot, 'node_modules', '@forge', 'cli', 'out', 'bin', 'cli.js')
  ];
  if (process.env.APPDATA) {
    candidates.push(
      path.join(process.env.APPDATA, 'npm', 'node_modules', '@forge', 'cli', 'out', 'bin', 'cli.js')
    );
  }
  try {
    const npmRoot = execSync('npm root -g', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    if (npmRoot) {
      candidates.push(path.join(npmRoot, '@forge', 'cli', 'out', 'bin', 'cli.js'));
    }
  } catch {
    // Ignore global npm probe failure in restricted environments
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

let cachedForgeCliJs;
function getForgeCliEntryJs() {
  if (cachedForgeCliJs === undefined) {
    cachedForgeCliJs = resolveForgeCliEntryJs();
  }
  return cachedForgeCliJs;
}

/**
 * Run a Node script directly via `execFileSync(process.execPath, ...)` with `shell: false`
 * so spaces in `Program Files/nodejs/node.exe` or multi-word arguments never split.
 */
function runNodeScript(scriptAbsPath, args = []) {
  return execFileSync(process.execPath, [scriptAbsPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function selectManifestTarget(target, extraArgs = []) {
  const out = runNodeScript(SELECT_SCRIPT, [target, ...extraArgs]);
  if (out && out.trim()) {
    console.log(out.trim());
  }
}

function validateActiveManifest() {
  const out = runNodeScript(VALIDATE_SCRIPT, []);
  if (out && out.trim()) {
    console.log(out.trim());
  }
}

/**
 * Execute `forge` without ever invoking interactive TTY stdin (`stdin: 'ignore'`) and without
 * passing `process.execPath` through `shell: true`.
 */
function runForge(args, opts = {}) {
  const stdio = opts.capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'];
  const forgeCliJs = getForgeCliEntryJs();
  if (forgeCliJs) {
    return spawnSync(process.execPath, [forgeCliJs, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      shell: false,
      stdio
    });
  }
  if (isWin) {
    const comspec = process.env.COMSPEC || 'cmd.exe';
    const commandLine = `"${['forge.cmd', ...args.map(quoteWinCmdArg)].join(' ')}"`;
    return spawnSync(comspec, ['/d', '/s', '/c', commandLine], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      shell: false,
      stdio
    });
  }
  return spawnSync('forge', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: false,
    stdio
  });
}

function runPnpm(args) {
  if (isWin) {
    const comspec = process.env.COMSPEC || 'cmd.exe';
    const commandLine = `"${['pnpm', ...args.map(quoteWinCmdArg)].join(' ')}"`;
    return spawnSync(comspec, ['/d', '/s', '/c', commandLine], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      shell: false,
      stdio: ['ignore', 'inherit', 'inherit']
    });
  }
  return spawnSync('pnpm', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'inherit', 'inherit']
  });
}

const helpCache = new Map();
export function forgeSupportsFlag(subcommandArgs, flag, runForgeFn = runForge) {
  const useDefaultRunner = runForgeFn === runForge;
  const cacheKey = subcommandArgs.join(' ');
  let helpText = useDefaultRunner ? helpCache.get(cacheKey) : undefined;
  if (helpText === undefined) {
    const res = runForgeFn([...subcommandArgs, '--help'], { capture: true });
    helpText = `${res?.stdout || ''}\n${res?.stderr || ''}`;
    if (useDefaultRunner) {
      helpCache.set(cacheKey, helpText);
    }
  }
  return helpText.includes(flag);
}

function withSupportedFlags(subcommandArgs, candidateFlags, supportsFlagFn = forgeSupportsFlag) {
  const resolved = [...subcommandArgs];
  for (const flag of candidateFlags) {
    if (supportsFlagFn(subcommandArgs, flag)) {
      resolved.push(flag);
    }
  }
  return resolved;
}

const ANSI_CSI_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;
const ATLASSIAN_SITE_HOSTNAME_RE =
  /(?<![@a-z0-9.-])([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.atlassian\.net)\b/i;

function stripAnsi(text) {
  return String(text || '').replace(ANSI_CSI_RE, '');
}

export function extractAtlassianSiteHostname(output) {
  const rawText =
    output && typeof output === 'object'
      ? `${output.stdout || ''}\n${output.stderr || ''}`
      : String(output || '');
  const match = stripAnsi(rawText).match(ATLASSIAN_SITE_HOSTNAME_RE);
  return match ? match[1].toLowerCase() : '';
}

export function normalizeSiteHostname(rawSite) {
  const cleaned = stripAnsi(String(rawSite || '')).trim();
  if (!cleaned) return '';
  const atlassianHost = extractAtlassianSiteHostname(cleaned);
  if (atlassianHost) {
    return atlassianHost;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
    try {
      return new URL(cleaned).hostname.trim().toLowerCase();
    } catch {
      return '';
    }
  }
  const bareCandidate = cleaned
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, '')
    .trim()
    .toLowerCase();
  if (
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
      bareCandidate
    )
  ) {
    return bareCandidate;
  }
  return '';
}

export function resolveTargetSiteHostname(options = {}) {
  const {
    siteArg = '',
    provisionedSite = '',
    provisionOutput = '',
    env = process.env
  } = options;
  const rawEnvSite =
    options.envSiteUrl !== undefined ? options.envSiteUrl : env?.FORGE_SITE_URL || '';
  return (
    normalizeSiteHostname(siteArg) ||
    normalizeSiteHostname(rawEnvSite) ||
    normalizeSiteHostname(provisionedSite) ||
    extractAtlassianSiteHostname(provisionOutput)
  );
}

export function resolveInstallSiteArgs(options = {}) {
  const { supportsFlagFn = forgeSupportsFlag } = options;
  const resolvedSite = resolveTargetSiteHostname(options);
  if (resolvedSite) {
    return {
      resolvedSite,
      targetSiteArgs: ['--site', resolvedSite],
      targetLabel: resolvedSite,
      skipped: false
    };
  }
  if (supportsFlagFn(['install'], '--demo-site')) {
    return {
      resolvedSite: '',
      targetSiteArgs: ['--demo-site'],
      targetLabel: 'demo site',
      skipped: false
    };
  }
  return {
    resolvedSite: '',
    targetSiteArgs: null,
    targetLabel: '',
    skipped: true
  };
}

export function parseDeveloperSpacesJson(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return [];
  const startArr = trimmed.indexOf('[');
  const endArr = trimmed.lastIndexOf(']');
  const jsonSlice =
    startArr !== -1 && endArr > startArr ? trimmed.slice(startArr, endArr + 1) : trimmed;
  try {
    const parsed = JSON.parse(jsonSlice);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.developerSpaces)
        ? parsed.developerSpaces
        : Array.isArray(parsed?.spaces)
          ? parsed.spaces
          : [];
    return list.filter((item) => item && typeof item.id === 'string' && item.id.trim().length > 0);
  } catch {
    return [];
  }
}

export function buildMissingDeveloperSpaceError(appName = 'InterlockForge', detail = '') {
  const suffix = detail ? `\nCLI output: ${detail}` : '';
  return new Error(
    `[forge-bootstrap-live] Non-interactive registration for "${appName}" requires an Atlassian Developer Space (0 Developer Spaces returned by \`forge developer-spaces list --json\`; never falling back to \`--personal\` because Personal apps cannot be listed on Atlassian Marketplace).\n` +
      'Actionable recovery (never falling back to interactive TTY prompt):\n' +
      '  1. Create or copy your Developer Space UUID at https://developer.atlassian.com/console/myapps/\n' +
      '  2. Re-run with `--developer-space-id <uuid>` (or set `FORGE_DEVELOPER_SPACE_ID=<uuid>`).' +
      suffix
  );
}

export function discoverDeveloperSpaceSelection(cliSpaceId, appName = 'InterlockForge') {
  const explicitSpaceId = (cliSpaceId || process.env.FORGE_DEVELOPER_SPACE_ID || '').trim();
  if (explicitSpaceId) {
    console.log(`[forge-bootstrap-live] Using explicit Developer Space ID: ${explicitSpaceId}`);
    return {
      mode: 'space',
      spaceId: explicitSpaceId,
      discoveredSpacesCount: 1,
      registerArgs: ['--developer-space-id', explicitSpaceId]
    };
  }

  const listCmd = withSupportedFlags(['developer-spaces', 'list'], ['--json', '--non-interactive']);
  const res = runForge(listCmd, { capture: true });
  const spaces = res.status === 0 ? parseDeveloperSpacesJson(res.stdout) : [];
  const activeSpace =
    spaces.find((s) => s.status !== 'INACTIVE' && s.active !== false) || spaces[0] || null;

  if (activeSpace) {
    console.log(
      `[forge-bootstrap-live] Discovered active Developer Space "${activeSpace.name || activeSpace.id}" (${activeSpace.id}).`
    );
    return {
      mode: 'space',
      spaceId: activeSpace.id,
      discoveredSpacesCount: spaces.length,
      registerArgs: ['--developer-space-id', activeSpace.id]
    };
  }

  const listDetail = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  throw buildMissingDeveloperSpaceError(appName, listDetail);
}

const JUDGE_PLACEHOLDER_UUID = '00000000-0000-4000-8000-000000000001';
const ARI_APP_UUID_RE =
  /^ari:cloud:ecosystem::app\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function syncMintedJudgeUuidIntoDocs(judgeAppAri, options = {}) {
  const match = String(judgeAppAri || '')
    .trim()
    .match(ARI_APP_UUID_RE);
  if (!match) {
    return { synced: false, uuid: null, updatedFiles: [] };
  }
  const uuid = match[1];
  if (/^00000000-0000-4000-8000-00000000000/i.test(uuid)) {
    return { synced: false, uuid: null, updatedFiles: [] };
  }

  const targetRoot = options.rootDir ? path.resolve(options.rootDir) : repoRoot;
  const candidateDocs = [
    'SKILL.md',
    path.join('skills', 'substation-interlock-analyst', 'SKILL.md'),
    'README.md'
  ];
  const updatedFiles = [];

  for (const relDoc of candidateDocs) {
    const docAbs = path.join(targetRoot, relDoc);
    if (!fs.existsSync(docAbs) || !fs.statSync(docAbs).isFile()) {
      continue;
    }
    const raw = fs.readFileSync(docAbs, 'utf8');
    const lfNormalized = raw.replace(/\r\n/g, '\n');
    const replaced = lfNormalized
      .replace(new RegExp(JUDGE_PLACEHOLDER_UUID, 'gi'), uuid)
      .split('<appId>')
      .join(uuid);
    if (replaced !== lfNormalized || (raw !== lfNormalized && replaced.includes(uuid))) {
      fs.writeFileSync(docAbs, Buffer.from(replaced, 'utf8'));
      updatedFiles.push(relDoc.replace(/\\/g, '/'));
    }
  }

  if (updatedFiles.length > 0) {
    console.log(
      `[forge-bootstrap-live] Synced minted Judge UUID (${uuid}) into: ${updatedFiles.join(', ')}`
    );
  }
  return { synced: true, uuid, updatedFiles };
}

export function installOrUpgradeProductOnSite({
  siteArg = '',
  provisionedSite = '',
  provisionOutput = '',
  env = process.env,
  envSiteUrl,
  product,
  bestEffort = false,
  supportsFlagFn = forgeSupportsFlag,
  runForgeFn = runForge,
  logger = console
}) {
  const siteResolution = resolveInstallSiteArgs({
    siteArg,
    provisionedSite,
    provisionOutput,
    env,
    envSiteUrl,
    supportsFlagFn
  });

  if (siteResolution.skipped || !siteResolution.targetSiteArgs) {
    const message =
      `[forge-bootstrap-live] Skipping automatic ${product} install: no *.atlassian.net site was resolved from --site, FORGE_SITE_URL, or \`forge site provision\`, and this Forge CLI does not support \`--demo-site\`. ` +
      'Run `pnpm run forge:bootstrap-live --site <your-site.atlassian.net>` (or set `FORGE_SITE_URL=<your-site.atlassian.net>`) to install onto your site.';
    logger.log(message);
    return {
      installed: false,
      upgraded: false,
      skipped: true,
      resolvedSite: '',
      targetSiteArgs: null,
      message
    };
  }

  const { resolvedSite, targetSiteArgs, targetLabel } = siteResolution;
  const installBase = withSupportedFlags(
    ['install'],
    ['--non-interactive', '--confirm-scopes', '--accept-terms'],
    supportsFlagFn
  );

  logger.log(
    `[forge-bootstrap-live] Installing judge app onto ${targetLabel} for ${product} (production)...`
  );
  const inst = runForgeFn(
    [...installBase, ...targetSiteArgs, '--product', product, '-e', 'production'],
    { capture: true }
  );
  const instOut = `${inst.stdout || ''}\n${inst.stderr || ''}`.trim();
  const alreadyInstalled = /already installed|use forge install --upgrade|existing installation/i.test(
    instOut
  );

  if (inst.status === 0 && !alreadyInstalled) {
    logger.log(`[forge-bootstrap-live] Installed on ${product} (production).`);
    return {
      installed: true,
      upgraded: false,
      skipped: false,
      resolvedSite,
      targetSiteArgs
    };
  }

  if (alreadyInstalled || /upgrade/i.test(instOut)) {
    logger.log(
      `[forge-bootstrap-live] Existing ${product} installation detected; running non-interactive upgrade...`
    );
    const upg = runForgeFn(
      [...installBase, '--upgrade', ...targetSiteArgs, '--product', product, '-e', 'production'],
      { capture: true }
    );
    if (upg.status === 0) {
      logger.log(`[forge-bootstrap-live] Upgraded ${product} installation (production).`);
      return {
        installed: false,
        upgraded: true,
        skipped: false,
        resolvedSite,
        targetSiteArgs
      };
    }
    const upgOut = `${upg.stdout || ''}\n${upg.stderr || ''}`.trim();
    if (bestEffort) {
      logger.warn(
        `[forge-bootstrap-live] Best-effort ${product} upgrade skipped: ${upgOut.split(/\r?\n/)[0] || upg.status}`
      );
      return {
        installed: false,
        upgraded: false,
        skipped: true,
        resolvedSite,
        targetSiteArgs
      };
    }
    throw new Error(`[forge-bootstrap-live] forge install --upgrade failed for ${product}:\n${upgOut}`);
  }

  if (bestEffort) {
    logger.warn(
      `[forge-bootstrap-live] Best-effort ${product} install skipped: ${instOut.split(/\r?\n/)[0] || inst.status}`
    );
    return {
      installed: false,
      upgraded: false,
      skipped: true,
      resolvedSite,
      targetSiteArgs
    };
  }
  throw new Error(`[forge-bootstrap-live] forge install failed for ${product}:\n${instOut}`);
}

function main() {
  const argv = process.argv.slice(2);
  const cliSpaceId = parseCliFlagValue(argv, '--developer-space-id');
  const siteArg = parseCliFlagValue(argv, '--site');
  const skipProvision = argv.includes('--skip-provision');
  const installDemo = argv.includes('--install-demo');
  const withConfluence = argv.includes('--with-confluence');
  const marketplaceOnly = argv.includes('--marketplace-only');
  const judgeOnly = argv.includes('--judge-only');
  const noPreview = argv.includes('--no-preview');
  const allowUnauthenticatedDryRun = argv.includes('--allow-unauthenticated-dry-run');

  console.log('[forge-bootstrap-live] Checking Forge CLI authentication (`forge whoami`)...');
  const whoami = runForge(['whoami'], { capture: true });
  if (whoami.status !== 0) {
    const whoamiDetail = `${whoami.stderr || ''}\n${whoami.stdout || ''}`.trim();
    const authMessage =
      '[forge-bootstrap-live] Forge CLI is not authenticated (`forge whoami` exited non-zero).' +
      (whoamiDetail ? `\nCLI output: ${whoamiDetail}` : '') +
      '\nRun `forge login` (or set FORGE_EMAIL and FORGE_API_TOKEN), then re-run `pnpm run forge:bootstrap-live`.';
    if (allowUnauthenticatedDryRun) {
      console.warn(
        `${authMessage}\n[forge-bootstrap-live] --allow-unauthenticated-dry-run passed; exiting cleanly.`
      );
      return;
    }
    console.error(authMessage);
    process.exit(1);
  }

  try {
    // 1. Provision 90-day Enterprise demo site (non-fatal if already provisioned on account)
    let provisionedSite = '';
    if (!skipProvision && !marketplaceOnly) {
      console.log('[forge-bootstrap-live] Ensuring demo development site is provisioned (`forge site provision`)...');
      const provisionArgs = withSupportedFlags(['site', 'provision'], ['--non-interactive', '--accept-terms']);
      const prov = runForge(provisionArgs, { capture: true });
      provisionedSite = extractAtlassianSiteHostname(prov);
      if (prov.status === 0) {
        console.log(
          provisionedSite
            ? `[forge-bootstrap-live] Demo development site provisioned (${provisionedSite}).`
            : '[forge-bootstrap-live] Demo development site provisioned.'
        );
      } else {
        const combined = `${prov.stdout || ''}\n${prov.stderr || ''}`.trim();
        console.log(
          '[forge-bootstrap-live] `forge site provision` skipped or existing demo site already active' +
            (provisionedSite ? ` (${provisionedSite})` : '') +
            ':\n' +
            `  ${combined.split(/\r?\n/)[0] || 'Continuing with app registration & deployment.'}`
        );
      }
    }

    const explicitSite = resolveTargetSiteHostname({
      siteArg,
      envSiteUrl: process.env.FORGE_SITE_URL
    });
    const resolvedSite = explicitSite || provisionedSite;

    // 2. Build Custom UI static bundle before registration / linting / deployment
    console.log('[forge-bootstrap-live] Building Custom UI bundle (`pnpm run build:ui`)...');
    const buildUi = runPnpm(['run', 'build:ui']);
    if (buildUi.status !== 0) {
      throw new Error(`[forge-bootstrap-live] Custom UI build failed (exit ${buildUi.status ?? 1}).`);
    }

    // 3. Discover Developer Space for non-interactive registration (never fallback to --personal or TTY prompt)
    const appsPath = path.join(repoRoot, '.forge-apps.json');
    const apps = JSON.parse(fs.readFileSync(appsPath, 'utf8'));
    const isPlaceholder = (id) =>
      typeof id !== 'string' || id.includes('00000000-0000-4000-8000-00000000000');
    const needsRegistration =
      (!marketplaceOnly && isPlaceholder(apps.judgeAppId)) ||
      (!judgeOnly && isPlaceholder(apps.marketplaceAppId));
    const primaryRegisterAppName =
      !marketplaceOnly && isPlaceholder(apps.judgeAppId)
        ? apps.judgeAppName || 'InterlockForge'
        : apps.marketplaceAppName || 'InterlockForge Safety Engine';
    const spaceSelection = needsRegistration
      ? discoverDeveloperSpaceSelection(cliSpaceId, primaryRegisterAppName)
      : null;

    const registerAppIfNeeded = (targetKey, appName, selectorTarget) => {
      if (!isPlaceholder(apps[targetKey])) {
        console.log(`[forge-bootstrap-live] Using existing ${targetKey}: ${apps[targetKey]}`);
        return;
      }

      const activeSpaceSelection =
        spaceSelection || discoverDeveloperSpaceSelection(cliSpaceId, appName);

      console.log(`[forge-bootstrap-live] Registering "${appName}" (${selectorTarget})...`);
      selectManifestTarget(selectorTarget);

      const regBase = withSupportedFlags(['register'], ['--non-interactive', '--accept-terms']);
      if (!regBase.includes('--non-interactive')) {
        regBase.push('--non-interactive');
      }
      const nameArgs = forgeSupportsFlag(['register'], '--name') ? ['--name', appName] : [appName];
      const regArgs = [...regBase, ...activeSpaceSelection.registerArgs, ...nameArgs];
      const reg = runForge(regArgs, { capture: true });

      if (reg.status !== 0) {
        const regDetail = `${reg.stdout || ''}\n${reg.stderr || ''}`.trim();
        if (
          activeSpaceSelection.discoveredSpacesCount === 0 ||
          /developer[\s-]*space|select a space|interactive/i.test(regDetail)
        ) {
          throw buildMissingDeveloperSpaceError(appName, regDetail);
        }
        throw new Error(
          `[forge-bootstrap-live] forge register failed for "${appName}" (exit ${reg.status ?? 1}):\n${regDetail}`
        );
      }

      const updatedManifest = YAML.parse(
        fs.readFileSync(path.join(repoRoot, 'manifest.yml'), 'utf8')
      );
      if (typeof updatedManifest?.app?.id === 'string') {
        apps[targetKey] = updatedManifest.app.id;
        fs.writeFileSync(appsPath, Buffer.from(JSON.stringify(apps, null, 2) + '\n', 'utf8'));
        console.log(`[forge-bootstrap-live] Recorded ${targetKey}=${apps[targetKey]}`);
      }
    };

    if (!marketplaceOnly) {
      registerAppIfNeeded('judgeAppId', apps.judgeAppName || 'InterlockForge', 'judge');
      syncMintedJudgeUuidIntoDocs(apps.judgeAppId);
    }
    if (!judgeOnly) {
      registerAppIfNeeded(
        'marketplaceAppId',
        apps.marketplaceAppName || 'InterlockForge Safety Engine',
        'marketplace'
      );
    }

    const lintArgs = withSupportedFlags(['lint'], ['--non-interactive']);
    const deployBase = withSupportedFlags(['deploy'], ['--non-interactive']);
    if (!deployBase.includes('--non-interactive')) {
      deployBase.push('--non-interactive');
    }

    // 4. Deploy judge (development + production + site install/upgrade) when --marketplace-only is not restricting
    if (!marketplaceOnly) {
      console.log('[forge-bootstrap-live] Selecting, validating & linting "judge" manifest...');
      selectManifestTarget('judge');
      validateActiveManifest();

      const lintJudge = runForge(lintArgs);
      if (lintJudge.status !== 0) {
        throw new Error(`[forge-bootstrap-live] forge lint (judge) failed (exit ${lintJudge.status ?? 1}).`);
      }

      console.log('[forge-bootstrap-live] Deploying judge manifest to development...');
      const judgeDev = runForge([...deployBase, '-e', 'development']);
      if (judgeDev.status !== 0) {
        throw new Error(
          `[forge-bootstrap-live] forge deploy judge (-e development) failed (exit ${judgeDev.status ?? 1}).`
        );
      }

      console.log('[forge-bootstrap-live] Deploying judge manifest to production...');
      const judgeProd = runForge([...deployBase, '-e', 'production']);
      if (judgeProd.status !== 0) {
        throw new Error(
          `[forge-bootstrap-live] forge deploy judge (-e production) failed (exit ${judgeProd.status ?? 1}).`
        );
      }

      if (installDemo || Boolean(resolvedSite) || !skipProvision) {
        const strictJiraInstall = installDemo || Boolean(explicitSite);
        const jiraInstall = installOrUpgradeProductOnSite({
          siteArg,
          provisionedSite,
          product: 'Jira',
          bestEffort: !strictJiraInstall
        });
        if (withConfluence && !jiraInstall?.skipped) {
          installOrUpgradeProductOnSite({
            siteArg,
            provisionedSite,
            product: 'Confluence',
            bestEffort: true
          });
        }
      }
    }

    // 5. Select marketplace, lint, and deploy to development + production
    if (!judgeOnly) {
      const mktExtraArgs = noPreview ? ['--no-preview'] : [];
      console.log(
        `[forge-bootstrap-live] Selecting, validating & linting "marketplace"${noPreview ? ' (--no-preview)' : ''} manifest...`
      );
      selectManifestTarget('marketplace', mktExtraArgs);
      validateActiveManifest();

      const lintMkt = runForge(lintArgs);
      if (lintMkt.status !== 0) {
        throw new Error(
          `[forge-bootstrap-live] forge lint (marketplace) failed (exit ${lintMkt.status ?? 1}).`
        );
      }

      console.log('[forge-bootstrap-live] Deploying marketplace manifest to development...');
      const mktDev = runForge([...deployBase, '-e', 'development']);
      if (mktDev.status !== 0) {
        throw new Error(
          `[forge-bootstrap-live] forge deploy marketplace (-e development) failed (exit ${mktDev.status ?? 1}).`
        );
      }

      console.log('[forge-bootstrap-live] Deploying marketplace manifest to production...');
      const mktProd = runForge([...deployBase, '-e', 'production']);
      if (mktProd.status !== 0) {
        throw new Error(
          `[forge-bootstrap-live] forge deploy marketplace (-e production) failed (exit ${mktProd.status ?? 1}).`
        );
      }
    }

    console.log(
      '[forge-bootstrap-live] Live Forge bootstrap complete (judge + marketplace deployed across development & production).'
    );
  } finally {
    console.log('[forge-bootstrap-live] Restoring active "judge" manifest before exit...');
    selectManifestTarget('judge');
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
