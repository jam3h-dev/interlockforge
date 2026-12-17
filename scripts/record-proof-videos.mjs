import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BUILD_DIR = path.join(REPO_ROOT, 'static', 'control-room', 'build');
const OUTPUT_DIR =
  process.env.INTERLOCKFORGE_RETURN_DIR || path.join(os.tmpdir(), 'InterlockForge_Build_Return');
const ARTIFACT_VIDEOS_DIR = path.join(REPO_ROOT, 'artifacts', 'videos');
const ARTIFACT_PROOFS_DIR = path.join(REPO_ROOT, 'artifacts', 'proofs');
const SUBPATH_PREFIX = '/forge-iframe-subpath/';

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function redactHome(text) {
  const home = os.homedir();
  if (!home) return String(text);
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const slashHome = home.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(text)
    .replace(new RegExp(escaped, 'gi'), '$HOME')
    .replace(new RegExp(slashHome, 'gi'), '$HOME');
}

function resolveFfmpegBinary() {
  const pathCheck = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (pathCheck.status === 0) {
    return 'ffmpeg';
  }

  const localAppData = process.env.LOCALAPPDATA || '';
  if (localAppData) {
    const msPwDir = path.join(localAppData, 'ms-playwright');
    if (fs.existsSync(msPwDir)) {
      const entries = fs
        .readdirSync(msPwDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith('ffmpeg-'))
        .map((d) => d.name)
        .sort()
        .reverse();
      for (const dirName of entries) {
        for (const exeName of ['ffmpeg-win64.exe', 'ffmpeg.exe', 'ffmpeg-linux', 'ffmpeg-mac']) {
          const candidate = path.join(msPwDir, dirName, exeName);
          if (fs.existsSync(candidate)) {
            return candidate;
          }
        }
      }
    }
  }

  throw new Error('Could not locate ffmpeg on PATH or in ms-playwright cache');
}

function copyVideoOutputs(srcMp4Path, fileNames) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.mkdirSync(ARTIFACT_VIDEOS_DIR, { recursive: true });
  for (const name of fileNames) {
    const outTarget = path.join(OUTPUT_DIR, name);
    if (path.resolve(srcMp4Path) !== path.resolve(outTarget)) {
      fs.copyFileSync(srcMp4Path, outTarget);
    }
    const artifactTarget = path.join(ARTIFACT_VIDEOS_DIR, name);
    if (path.resolve(srcMp4Path) !== path.resolve(artifactTarget)) {
      fs.copyFileSync(srcMp4Path, artifactTarget);
    }
  }
}

function transcodeAndVerifyMp4(ffmpegBin, webmPath, mp4Path, expectedRes, aliasNames = []) {
  if (!fs.existsSync(webmPath)) {
    throw new Error(`Recorded WebM file missing: ${redactHome(webmPath)}`);
  }
  const webmStat = fs.statSync(webmPath);
  if (webmStat.size < 10_000) {
    throw new Error(`Recorded WebM file too small (${webmStat.size}B): ${redactHome(webmPath)}`);
  }

  if (fs.existsSync(mp4Path)) {
    fs.rmSync(mp4Path, { force: true });
  }

  const encodeRes = spawnSync(
    ffmpegBin,
    [
      '-y',
      '-i',
      webmPath,
      '-vf',
      `scale=${expectedRes.replace('x', ':')}:flags=lanczos`,
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '15',
      '-g',
      '12',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      mp4Path,
    ],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );

  if (encodeRes.status !== 0 || !fs.existsSync(mp4Path)) {
    throw new Error(
      `ffmpeg H.264 encode failed (${encodeRes.status}):\n${redactHome(encodeRes.stderr || '')}`,
    );
  }

  const mp4Bytes = fs.statSync(mp4Path).size;
  if (mp4Bytes <= 50_000) {
    throw new Error(
      `Output MP4 ${path.basename(mp4Path)} must exceed 50000 bytes (got ${mp4Bytes} bytes)`,
    );
  }

  const probeRes = spawnSync(ffmpegBin, ['-i', mp4Path, '-f', 'null', '-'], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const probeLog = `${probeRes.stdout || ''}\n${probeRes.stderr || ''}`;

  const durMatch = probeLog.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!durMatch) {
    throw new Error(`Could not parse MP4 duration for ${path.basename(mp4Path)}`);
  }
  const durationSec =
    Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number.parseFloat(durMatch[3]);
  if (!Number.isFinite(durationSec) || durationSec < 8) {
    throw new Error(
      `MP4 ${path.basename(mp4Path)} duration too short (${durationSec.toFixed(2)}s, expected >= 8s)`,
    );
  }

  const frameMatches = [...probeLog.matchAll(/frame=\s*(\d+)/g)];
  const frameCount =
    frameMatches.length > 0 ? Number(frameMatches[frameMatches.length - 1][1]) : 0;
  if (frameCount <= 60) {
    throw new Error(`MP4 ${path.basename(mp4Path)} frame count too low (${frameCount})`);
  }

  if (!/Video:\s*h264/i.test(probeLog) || !/yuv420p/i.test(probeLog)) {
    throw new Error(`MP4 ${path.basename(mp4Path)} did not verify as h264 yuv420p`);
  }

  const resRegex = new RegExp(`\\b${expectedRes}\\b`);
  if (!resRegex.test(probeLog)) {
    throw new Error(
      `MP4 ${path.basename(mp4Path)} did not verify at expected resolution ${expectedRes}`,
    );
  }

  copyVideoOutputs(mp4Path, [path.basename(mp4Path), ...aliasNames]);

  const summary = {
    file: path.basename(mp4Path),
    aliases: aliasNames,
    bytes: mp4Bytes,
    durationSec: Number(durationSec.toFixed(2)),
    frames: frameCount,
    resolution: expectedRes,
    codec: 'h264/yuv420p',
  };
  console.log(`[VIDEO_METRIC] ${JSON.stringify(summary)}`);
  return summary;
}

async function startSubpathServer() {
  const indexHtml = path.join(BUILD_DIR, 'index.html');
  if (!fs.existsSync(indexHtml)) {
    throw new Error('static/control-room/build/index.html missing; run pnpm run build:ui first');
  }
  const buildRootWithSep = BUILD_DIR.endsWith(path.sep) ? BUILD_DIR : `${BUILD_DIR}${path.sep}`;

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    if (!pathname.startsWith(SUBPATH_PREFIX)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const rel = decodeURIComponent(pathname.slice(SUBPATH_PREFIX.length));
    const targetRel = rel === '' || rel.endsWith('/') ? path.join(rel, 'index.html') : rel;
    const resolved = path.resolve(BUILD_DIR, targetRel);
    if (
      (resolved !== BUILD_DIR && !resolved.startsWith(buildRootWithSep)) ||
      !fs.existsSync(resolved) ||
      !fs.statSync(resolved).isFile()
    ) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(fs.readFileSync(resolved));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  return {
    server,
    subpathBaseUrl: `http://127.0.0.1:${addr.port}${SUBPATH_PREFIX}`,
  };
}

async function setRangeValue(page, testId, valueStr) {
  await page.evaluate(
    ({ tid, val }) => {
      const slider = document.querySelector(`[data-testid="${tid}"]`);
      if (!slider) throw new Error(`Missing slider ${tid}`);
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(slider, val);
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    },
    { tid: testId, val: String(valueStr) },
  );
}

async function inspectPromptInjectionOnWo105(page) {
  const wo105Row = page.getByTestId('wo-row-WO-105');
  if ((await wo105Row.count()) > 0 && (await wo105Row.first().isVisible())) {
    await wo105Row.first().click();
    await page.waitForTimeout(450);
  }
  const openWo105Btn = page.getByTestId('open-ptw-drawer-WO-105');
  if ((await openWo105Btn.count()) > 0 && (await openWo105Btn.first().isVisible())) {
    await openWo105Btn.first().click();
    await page.waitForTimeout(1150);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(350);
    const closeBtn = page.locator('.drawer-dialog button', { hasText: /^Close$/i });
    if ((await closeBtn.count()) > 0 && (await closeBtn.first().isVisible())) {
      await closeBtn.first().click();
      await page.waitForTimeout(300);
    }
  }
}

async function attachHostFilterInterceptor(context) {
  await context.route(
    (url) =>
      /^https?:\/\/local\.adguard\.org(?:\/|$)/i.test(url.toString()) ||
      /^https?:\/\/[^/]*kaspersky-labs\.com(?:\/|$)/i.test(url.toString()),
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/javascript; charset=utf-8',
        body: '',
      }),
  );
}

async function attachZeroFlashThemeGuard(context, fallbackTheme = 'light') {
  await context.addInitScript((defaultTheme) => {
    const resolveBootTheme = () => {
      try {
        const qTheme = new URLSearchParams(window.location.search).get('theme');
        if (qTheme === 'dark' || qTheme === 'light') {
          return qTheme;
        }
      } catch {
        // Ignore URL parse issues on about:blank
      }
      return defaultTheme === 'dark' ? 'dark' : 'light';
    };

    const applyPrePaintTheme = () => {
      const root = document.documentElement;
      if (!root) return false;
      const mode = resolveBootTheme();
      root.setAttribute('data-standalone-preview', 'true');
      root.setAttribute('data-color-mode', mode);
      if (!document.getElementById('ilock-video-sync-theme')) {
        const styleEl = document.createElement('style');
        styleEl.id = 'ilock-video-sync-theme';
        styleEl.textContent =
          'html[data-color-mode="dark"], html[data-color-mode="dark"] body { background-color: #14181C; color-scheme: dark; }\n' +
          'html[data-color-mode="light"], html[data-color-mode="light"] body { background-color: #F0F3F7; color-scheme: light; }\n' +
          '.jira-host-mock-frame { transition: none !important; }';
        (document.head || root).appendChild(styleEl);
      }
      return true;
    };

    if (!applyPrePaintTheme()) {
      const obs = new MutationObserver(() => {
        if (applyPrePaintTheme()) {
          obs.disconnect();
        }
      });
      obs.observe(document, { childList: true, subtree: true });
    }
  }, fallbackTheme);
}

async function transitionSpaUrlAndTheme(page, nextSearch) {
  await page.evaluate((searchStr) => {
    const qTheme = new URLSearchParams(searchStr).get('theme');
    if (qTheme === 'dark' || qTheme === 'light') {
      document.documentElement.setAttribute('data-standalone-preview', 'true');
      document.documentElement.setAttribute('data-color-mode', qTheme);
    }
    window.history.pushState({}, '', `${window.location.pathname}${searchStr}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new CustomEvent('ilock:urlchange'));
  }, nextSearch);
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function recordCockpitWalkthroughVideo(browser, subpathBaseUrl, stageDir, ffmpegBin) {
  console.log('[Video 1/3] Recording 1920x1080 Cockpit Walkthrough (with ?twg=live & WO-105 guard)...');
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'light',
    recordVideo: {
      dir: stageDir,
      size: { width: 1920, height: 1080 },
    },
  });
  await attachHostFilterInterceptor(context);
  await attachZeroFlashThemeGuard(context, 'light');

  const page = await context.newPage();
  const runtimeErrors = [];
  page.on('pageerror', (err) => runtimeErrors.push(String(err?.message || err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') runtimeErrors.push(msg.text());
  });
  const video = page.video();

  // 1. Arrival in Light Mode with Teamwork Graph Live provenance badge (?theme=light&twg=live)
  await page.goto(`${subpathBaseUrl}?theme=light&twg=live`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1100);

  // 2. Seed Crisis -> Simulate SOP Limit Drift (280A -> 240A) showing WO-102 flip green -> red above the fold
  await page.getByTestId('cta-seed-crisis').click();
  await page.waitForTimeout(850);
  await page.getByTestId('cta-simulate-drift').click();
  await page.waitForTimeout(1250);

  // Re-seed clean 280A baseline before stepping What-If slider smoothly 220 -> 255 -> 285 -> 310 A
  await page.getByTestId('cta-seed-crisis').click();
  await page.waitForTimeout(700);

  // 3. Smooth What-If Phase Current slider sweep + tab switch to SOP Envelope Registry & back
  for (const amps of [220, 255, 285, 310]) {
    await setRangeValue(page, 'slider-current-a', amps);
    await page.waitForTimeout(450);
  }
  const sopTab = page.getByTestId('tab-sop-registry');
  if ((await sopTab.count()) > 0) {
    await sopTab.click();
    await page.waitForTimeout(850);
    await page.getByTestId('tab-what-if-simulator').click();
    await page.waitForTimeout(700);
  }

  // 4. Toggle Dark Mode -> switch across 1MW EV Depot -> Pharma Autoclave -> Substation Bay B-04
  await page.getByTestId('theme-toggle').click();
  await page.waitForTimeout(950);

  await page.getByTestId('preset-MEGAWATT_EV_1MW').click();
  await page.waitForTimeout(950);

  await page.getByTestId('preset-PHARMA_AUTOCLAVE').click();
  await page.waitForTimeout(950);

  await page.getByTestId('preset-SUBSTATION_22KV').click();
  await page.waitForTimeout(850);

  // 5. Inspect WO-105 showing indirect prompt-injection guard before remediating WO-103
  await inspectPromptInjectionOnWo105(page);

  // Bind OPS-404 via BindWorkOrderModal
  await page.getByTestId('cta-bind-work-order').click();
  await page.waitForTimeout(450);
  await page.getByTestId('bind-issue-key').fill('OPS-404');
  await page.getByTestId('bind-summary').fill('Busbar Differential Relay Verification');
  const bindCurrent = page.getByTestId('bind-current-a');
  if ((await bindCurrent.count()) > 0 && (await bindCurrent.isVisible())) {
    await bindCurrent.fill('195');
  }
  await page.waitForTimeout(500);
  await page.getByTestId('bind-submit').click();
  await page.waitForTimeout(900);

  // Ask Rovo Safety Advisor on tripped WO-103
  await page.getByTestId('ask-rovo-btn-WO-103').first().click();
  await page.waitForTimeout(850);

  // 6. Open Closed-Loop Remediation Drawer on WO-103 -> Apply Safe Window & Derate -> Issue Official PTW
  await page.getByTestId('open-ptw-drawer-WO-103').first().click();
  await page.waitForTimeout(900);

  await page.getByTestId('apply-safe-remediation').click();
  await page.locator('[data-testid="issue-ptw-cert"]:not([disabled])').waitFor({ state: 'visible' });
  await page.waitForTimeout(850);

  const issueBtn = page.getByTestId('issue-ptw-cert');
  const certIdEl = page.getByTestId('ptw-cert-id');
  const alreadyIssued =
    (await certIdEl.count()) > 0 &&
    (await certIdEl.isVisible()) &&
    /PTW-2026-[0-9A-F]{8}/.test((await certIdEl.textContent()) || '');
  if (!alreadyIssued && (await issueBtn.count()) > 0 && (await issueBtn.isVisible())) {
    await issueBtn.click();
  }
  await page.waitForTimeout(1650);

  await page.close();
  await context.close();

  if (runtimeErrors.length > 0) {
    throw new Error(`Cockpit walkthrough video encountered runtime errors: ${runtimeErrors.join(' | ')}`);
  }

  const webmPath = await video.path();
  const mp4Path = path.join(OUTPUT_DIR, 'interlockforge-cockpit-walkthrough-1920x1080.mp4');
  return transcodeAndVerifyMp4(ffmpegBin, webmPath, mp4Path, '1920x1080', [
    'interlockforge-control-room-proof-1920x1080.mp4',
  ]);
}

async function recordCrisisToPtwVideo(browser, subpathBaseUrl, stageDir, ffmpegBin) {
  console.log(
    '[Video 2/3] Recording 1920x1080 Crisis-to-PTW & Jira Issue Panel Flow (?twg=live & WO-105 guard)...',
  );
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    colorScheme: 'dark',
    recordVideo: {
      dir: stageDir,
      size: { width: 1920, height: 1080 },
    },
  });
  await attachHostFilterInterceptor(context);
  await attachZeroFlashThemeGuard(context, 'dark');

  const page = await context.newPage();
  const runtimeErrors = [];
  page.on('pageerror', (err) => runtimeErrors.push(String(err?.message || err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') runtimeErrors.push(msg.text());
  });
  const video = page.video();

  // 1. Dark Mode SCADA Control Room with Teamwork Graph Live (?theme=dark&twg=live)
  await page.goto(`${subpathBaseUrl}?theme=dark&twg=live`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1100);

  // Seed crisis & briefly inspect WO-105 prompt-injection rejection before remediating WO-103
  await page.getByTestId('cta-seed-crisis').click();
  await page.waitForTimeout(850);

  await inspectPromptInjectionOnWo105(page);

  // 2. Closed-loop WO-103 remediation -> FIPS 180-4 SHA-256 PTW-2026-<HASH8> seal
  await page.getByTestId('open-ptw-drawer-WO-103').first().click();
  await page.waitForTimeout(850);

  await page.getByTestId('apply-safe-remediation').click();
  await page.locator('[data-testid="issue-ptw-cert"]:not([disabled])').waitFor({ state: 'visible' });
  await page.waitForTimeout(800);

  const cockpitIssueBtn = page.getByTestId('issue-ptw-cert');
  const cockpitCertEl = page.getByTestId('ptw-cert-id');
  const cockpitIssued =
    (await cockpitCertEl.count()) > 0 &&
    (await cockpitCertEl.isVisible()) &&
    /PTW-2026-[0-9A-F]{8}/.test((await cockpitCertEl.textContent()) || '');
  if (!cockpitIssued && (await cockpitIssueBtn.count()) > 0 && (await cockpitIssueBtn.isVisible())) {
    await cockpitIssueBtn.click();
  }
  await page.waitForTimeout(1400);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  // 3. Jira Issue Panel surface via synchronous SPA + data-color-mode transitions (0 white-flash / 0 dark-on-dark frames)
  await transitionSpaUrlAndTheme(
    page,
    '?surface=issuePanel&view=issue-panel&issueKey=WO-104&theme=dark&twg=live&frameWidth=800',
  );
  await page.waitForTimeout(1150);

  const askRovo = page.getByTestId('ask-rovo-btn-WO-104');
  if ((await askRovo.count()) > 0) {
    await askRovo.first().click();
  } else {
    const fallbackRovo = page.getByTestId('ask-rovo-btn');
    if ((await fallbackRovo.count()) > 0) {
      await fallbackRovo.first().click();
    }
  }
  await page.waitForTimeout(900);

  await transitionSpaUrlAndTheme(
    page,
    '?surface=issuePanel&view=issue-panel&issueKey=WO-101&theme=light&twg=live&frameWidth=800',
  );
  await page.waitForTimeout(1250);

  await transitionSpaUrlAndTheme(
    page,
    '?surface=issuePanel&view=issue-panel&issueKey=PROJ-999&theme=dark&twg=live&frameWidth=360',
  );
  await page.waitForTimeout(1150);

  await page.getByTestId('cta-quick-bind-issue').click();
  await page.waitForTimeout(1500);

  await page.close();
  await context.close();

  if (runtimeErrors.length > 0) {
    throw new Error(`Crisis-to-PTW video encountered runtime errors: ${runtimeErrors.join(' | ')}`);
  }

  const webmPath = await video.path();
  const mp4Path = path.join(OUTPUT_DIR, 'interlockforge-crisis-to-ptw-flow-1920x1080.mp4');
  return transcodeAndVerifyMp4(ffmpegBin, webmPath, mp4Path, '1920x1080', []);
}

async function recordIssuePanelProofVideo(browser, subpathBaseUrl, stageDir, ffmpegBin) {
  console.log(
    '[Video 3/3] Recording true 1280x800 Jira Issue Panel Proof (Derated 263.5 A, Forge SQL Seed & zero-flash themes)...',
  );
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'dark',
    recordVideo: {
      dir: stageDir,
      size: { width: 1280, height: 800 },
    },
  });
  await attachHostFilterInterceptor(context);
  await attachZeroFlashThemeGuard(context, 'dark');

  const page = await context.newPage();
  const runtimeErrors = [];
  page.on('pageerror', (err) => runtimeErrors.push(String(err?.message || err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') runtimeErrors.push(msg.text());
  });
  const video = page.video();

  // 1. Arrive on tripped WO-103 at true 1280x800 viewport (Dark Mode, Forge SQL Seed badge visible)
  await page.goto(
    `${subpathBaseUrl}?surface=issuePanel&view=issue-panel&issueKey=WO-103&theme=dark&twg=live&frameWidth=800`,
    { waitUntil: 'networkidle' },
  );
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1200);

  const askRovoWo103 = page.getByTestId('ask-rovo-btn-WO-103');
  if ((await askRovoWo103.count()) > 0 && (await askRovoWo103.first().isVisible())) {
    await askRovoWo103.first().click();
    await page.waitForTimeout(950);
  }

  // 2. Open PTW remediation drawer inside 1280x800 Issue Panel -> Apply Safe Window & Derate (263.5 A) -> Issue PTW
  await page.getByTestId('issue-panel-primary-cta').first().click();
  await page.waitForTimeout(950);

  await page.getByTestId('apply-safe-remediation').click();
  await page.locator('[data-testid="issue-ptw-cert"]:not([disabled])').waitFor({ state: 'visible' });
  await page.waitForTimeout(900);

  const panelIssueBtn = page.getByTestId('issue-ptw-cert');
  const panelCertEl = page.getByTestId('ptw-cert-id');
  const panelIssued =
    (await panelCertEl.count()) > 0 &&
    (await panelCertEl.isVisible()) &&
    /PTW-2026-[0-9A-F]{8}/.test((await panelCertEl.textContent()) || '');
  if (!panelIssued && (await panelIssueBtn.count()) > 0 && (await panelIssueBtn.isVisible())) {
    await panelIssueBtn.click();
  }
  await page.waitForTimeout(1500);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(450);

  // 3. Synchronous theme transition to Light Mode on held WO-104 & clear WO-101
  await transitionSpaUrlAndTheme(
    page,
    '?surface=issuePanel&view=issue-panel&issueKey=WO-104&theme=light&twg=live&frameWidth=800',
  );
  await page.waitForTimeout(1300);

  await transitionSpaUrlAndTheme(
    page,
    '?surface=issuePanel&view=issue-panel&issueKey=WO-101&theme=light&twg=live&frameWidth=800',
  );
  await page.waitForTimeout(1200);

  // 4. Synchronous theme transition back to Dark Mode on 360px unbound PROJ-999 + Quick-Bind
  await transitionSpaUrlAndTheme(
    page,
    '?surface=issuePanel&view=issue-panel&issueKey=PROJ-999&theme=dark&twg=live&frameWidth=360',
  );
  await page.waitForTimeout(1150);

  await page.getByTestId('cta-quick-bind-issue').click();
  await page.waitForTimeout(1500);

  await page.close();
  await context.close();

  if (runtimeErrors.length > 0) {
    throw new Error(`Issue-panel 1280x800 video encountered runtime errors: ${runtimeErrors.join(' | ')}`);
  }

  const webmPath = await video.path();
  const mp4Path = path.join(OUTPUT_DIR, 'interlockforge-issue-panel-proof-1280x800.mp4');
  return transcodeAndVerifyMp4(ffmpegBin, webmPath, mp4Path, '1280x800', []);
}

async function captureFreshProofScreenshots(browser, subpathBaseUrl) {
  console.log('[Screenshots] Capturing Section 2 v2-*.png + canonical ISA-101/ADS visual proofs...');
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.mkdirSync(ARTIFACT_PROOFS_DIR, { recursive: true });

  const saveNamedOutputs = async (page, fileNames) => {
    const [primaryName, ...extraNames] = fileNames;
    const primaryOut = path.join(OUTPUT_DIR, primaryName);
    await page.screenshot({ path: primaryOut, fullPage: false });

    const primaryArtifact = path.join(ARTIFACT_PROOFS_DIR, primaryName);
    if (path.resolve(primaryOut) !== path.resolve(primaryArtifact)) {
      fs.copyFileSync(primaryOut, primaryArtifact);
    }

    for (const alias of extraNames) {
      const aliasOut = path.join(OUTPUT_DIR, alias);
      if (path.resolve(primaryOut) !== path.resolve(aliasOut)) {
        fs.copyFileSync(primaryOut, aliasOut);
      }
      const aliasArtifact = path.join(ARTIFACT_PROOFS_DIR, alias);
      if (path.resolve(primaryOut) !== path.resolve(aliasArtifact)) {
        fs.copyFileSync(primaryOut, aliasArtifact);
      }
    }
  };

  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
  });
  await attachHostFilterInterceptor(ctx);
  await attachZeroFlashThemeGuard(ctx, 'light');
  const page = await ctx.newPage();

  // 1. Light Theme 1440x900 (v2-light-theme-1440x900.png + canonical light)
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${subpathBaseUrl}?theme=light&twg=live`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await saveNamedOutputs(page, [
    'v2-light-theme-1440x900.png',
    'control-room-1440x900-light.png',
    'v2-control-room-1440x900-light.png',
  ]);

  // 2. Hero Cockpit 1440x900 Dark (v2-hero-cockpit-1440x900-dark.png + canonical dark)
  await page.goto(`${subpathBaseUrl}?theme=dark&twg=live`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await saveNamedOutputs(page, [
    'v2-hero-cockpit-1440x900-dark.png',
    'control-room-1440x900-dark.png',
    'v2-control-room-1440x900-dark.png',
  ]);

  // 3. 1MW EV Battery Preset 1440x900 Dark (v2-ev-battery-1440x900-dark.png)
  await page.getByTestId('preset-MEGAWATT_EV_1MW').click();
  await page.waitForTimeout(350);
  await saveNamedOutputs(page, ['v2-ev-battery-1440x900-dark.png']);

  // Switch back to 22kV Substation Bay B-04 for PTW Certificate Drawer proof
  await page.getByTestId('preset-SUBSTATION_22KV').click();
  await page.waitForTimeout(350);

  // 4. PTW Certificate Drawer 1440x900 Dark (v2-ptw-certificate-1440x900-dark.png + canonical)
  await page.getByTestId('open-ptw-drawer-WO-103').first().click();
  await page.getByTestId('apply-safe-remediation').click();
  await page.locator('[data-testid="issue-ptw-cert"]:not([disabled])').waitFor({ state: 'visible' });
  const certIdEl = page.getByTestId('ptw-cert-id');
  const issueBtn = page.getByTestId('issue-ptw-cert');
  const hasCert =
    (await certIdEl.count()) > 0 &&
    (await certIdEl.isVisible()) &&
    /PTW-2026-[0-9A-F]{8}/.test((await certIdEl.textContent()) || '');
  if (!hasCert && (await issueBtn.count()) > 0 && (await issueBtn.isVisible())) {
    await issueBtn.click();
  }
  await certIdEl.waitFor({ state: 'visible' });
  await saveNamedOutputs(page, [
    'v2-ptw-certificate-1440x900-dark.png',
    'ptw-certificate-1440x900-dark.png',
  ]);

  // 5. Issue Panel 800x520 Dark (v2-issue-panel-800x520-dark.png) + canonical 760x520 Light & 360x720 Dark
  await page.setViewportSize({ width: 800, height: 520 });
  await page.goto(
    `${subpathBaseUrl}?surface=issuePanel&view=issue-panel&issueKey=WO-103&theme=dark&twg=live`,
    { waitUntil: 'networkidle' },
  );
  await page.evaluate(() => document.fonts.ready);
  await saveNamedOutputs(page, ['v2-issue-panel-800x520-dark.png']);

  await page.setViewportSize({ width: 760, height: 520 });
  await page.goto(
    `${subpathBaseUrl}?surface=issuePanel&view=issue-panel&issueKey=WO-103&theme=light&twg=live`,
    { waitUntil: 'networkidle' },
  );
  await page.evaluate(() => document.fonts.ready);
  await saveNamedOutputs(page, [
    'issue-panel-760x520-tripped-light.png',
    'v2-issue-panel-760x520-tripped-light.png',
  ]);

  await page.setViewportSize({ width: 360, height: 720 });
  await page.goto(
    `${subpathBaseUrl}?surface=issuePanel&view=issue-panel&issueKey=WO-103&theme=dark&twg=live`,
    { waitUntil: 'networkidle' },
  );
  await page.evaluate(() => document.fonts.ready);
  await saveNamedOutputs(page, [
    'issue-panel-360x720-tripped-dark.png',
    'v2-issue-panel-360x720-tripped-dark.png',
  ]);

  // 6. Mobile 390x844 Dark (v2-mobile-390x844-dark.png) + canonical 390x844 Light
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${subpathBaseUrl}?theme=dark&twg=live`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await saveNamedOutputs(page, ['v2-mobile-390x844-dark.png']);

  await page.goto(`${subpathBaseUrl}?theme=light&twg=live`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await saveNamedOutputs(page, ['mobile-390x844-light.png', 'v2-mobile-390x844-light.png']);

  await page.close();
  await ctx.close();
}

async function main() {
  const ffmpegBin = resolveFfmpegBinary();
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const stageDir = path.join(os.tmpdir(), `interlockforge-video-stage-${Date.now()}`);
  fs.mkdirSync(stageDir, { recursive: true });

  const { server, subpathBaseUrl } = await startSubpathServer();
  const browser = await chromium.launch({ headless: true });

  try {
    await captureFreshProofScreenshots(browser, subpathBaseUrl);
    const v1 = await recordCockpitWalkthroughVideo(browser, subpathBaseUrl, stageDir, ffmpegBin);
    const v2 = await recordCrisisToPtwVideo(browser, subpathBaseUrl, stageDir, ffmpegBin);
    const v3 = await recordIssuePanelProofVideo(browser, subpathBaseUrl, stageDir, ffmpegBin);
    console.log(
      `[RECORD_VIDEOS_DONE] Recorded & verified 2x 1920x1080 + 1x true 1280x800 H.264 yuv420p MP4 walkthroughs + Section 2 & canonical PNGs: ${v1.file} (${v1.durationSec}s, ${v1.bytes}B), ${v2.file} (${v2.durationSec}s, ${v2.bytes}B), & ${v3.file} (${v3.resolution}, ${v3.durationSec}s, ${v3.bytes}B)`,
    );
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(() => resolve()));
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[RECORD_VIDEOS_FAILED]', redactHome(err?.stack || err?.message || String(err)));
  process.exit(1);
});
