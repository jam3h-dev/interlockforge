import { test, expect, type Page } from '@playwright/test';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BUILD_DIR = path.join(REPO_ROOT, 'static', 'control-room', 'build');
const PROOF_DIR =
  process.env.INTERLOCKFORGE_PROOF_DIR || path.join(os.tmpdir(), 'InterlockForge_Build_Return');
const SUBPATH_PREFIX = '/forge-iframe-subpath/';

const MIME_BY_EXT: Record<string, string> = {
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
  '.txt': 'text/plain; charset=utf-8',
};

interface ProjectPageViewportCase {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly isDesktop: boolean;
  readonly proofNameByTheme: Partial<Record<'light' | 'dark', string>>;
}

const PROJECT_PAGE_VIEWPORTS: readonly ProjectPageViewportCase[] = [
  {
    label: '1440x900',
    width: 1440,
    height: 900,
    isDesktop: true,
    proofNameByTheme: {
      light: 'control-room-1440x900-light.png',
      dark: 'control-room-1440x900-dark.png',
    },
  },
  {
    label: '1440x780',
    width: 1440,
    height: 780,
    isDesktop: true,
    proofNameByTheme: {},
  },
  {
    label: '390x844',
    width: 390,
    height: 844,
    isDesktop: false,
    proofNameByTheme: {
      light: 'mobile-390x844-light.png',
    },
  },
];

interface IssuePanelViewportCase {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly trippedProofTheme: 'light' | 'dark' | null;
  readonly trippedProofName: string | null;
}

const ISSUE_PANEL_VIEWPORTS: readonly IssuePanelViewportCase[] = [
  {
    label: '800x520',
    width: 800,
    height: 520,
    trippedProofTheme: null,
    trippedProofName: null,
  },
  {
    label: '760x520',
    width: 760,
    height: 520,
    trippedProofTheme: 'light',
    trippedProofName: 'issue-panel-760x520-tripped-light.png',
  },
  {
    label: '360x720',
    width: 360,
    height: 720,
    trippedProofTheme: 'dark',
    trippedProofName: 'issue-panel-360x720-tripped-dark.png',
  },
];

const THEMES = ['light', 'dark'] as const;

interface TelemetryCollectors {
  consoleErrors: string[];
  pageErrors: string[];
  badResponses: string[];
  externalRequests: string[];
  woff2LoadedCount: number;
}

async function saveDualProofScreenshot(page: Page, baseFilename: string): Promise<void> {
  const canonicalPath = path.join(PROOF_DIR, baseFilename);
  const v2Path = path.join(PROOF_DIR, `v2-${baseFilename}`);
  await page.screenshot({ path: canonicalPath, fullPage: false });
  fs.copyFileSync(canonicalPath, v2Path);

  expect(fs.existsSync(canonicalPath)).toBe(true);
  expect(fs.statSync(canonicalPath).size).toBeGreaterThan(5000);
  expect(fs.existsSync(v2Path)).toBe(true);
  expect(fs.statSync(v2Path).size).toBeGreaterThan(5000);
}

function attachTelemetryCollectors(page: Page, allowedOrigin: string): TelemetryCollectors {
  const collectors: TelemetryCollectors = {
    consoleErrors: [],
    pageErrors: [],
    badResponses: [],
    externalRequests: [],
    woff2LoadedCount: 0,
  };

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      collectors.consoleErrors.push(msg.text());
    }
  });

  page.on('pageerror', (err) => {
    collectors.pageErrors.push(String(err?.stack || err?.message || err));
  });

  page.on('request', (req) => {
    const url = req.url();
    const isHostLocalFilterInjection =
      /^https?:\/\/local\.adguard\.org(?:\/|$)/i.test(url) ||
      /^https?:\/\/[^/]*kaspersky-labs\.com(?:\/|$)/i.test(url);
    if (
      !isHostLocalFilterInjection &&
      !url.startsWith(allowedOrigin) &&
      !url.startsWith('data:') &&
      !url.startsWith('blob:') &&
      url !== 'about:blank'
    ) {
      collectors.externalRequests.push(url);
    }
  });

  page.on('response', (res) => {
    const status = res.status();
    const url = res.url();
    if (status >= 400) {
      collectors.badResponses.push(`${status} ${url}`);
    }
    if (status === 200 && url.includes('.woff2')) {
      collectors.woff2LoadedCount += 1;
    }
  });

  return collectors;
}

function assertCleanTelemetry(collectors: TelemetryCollectors, contextLabel: string): void {
  expect(collectors.externalRequests, `${contextLabel}: zero external network requests`).toEqual([]);
  expect(collectors.badResponses, `${contextLabel}: zero HTTP >= 400 responses`).toEqual([]);
  expect(collectors.pageErrors, `${contextLabel}: zero uncaught pageerror/BridgeAPIError`).toEqual(
    [],
  );
  expect(collectors.consoleErrors, `${contextLabel}: zero console.error messages`).toEqual([]);
}

let server: http.Server;
let serverOrigin = '';
let subpathBaseUrl = '';

test.beforeAll(async () => {
  const indexHtmlPath = path.join(BUILD_DIR, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(
      'Custom UI build missing at static/control-room/build/index.html. Run "pnpm run build:ui" first.',
    );
  }
  fs.mkdirSync(PROOF_DIR, { recursive: true });

  const buildRootWithSep = BUILD_DIR.endsWith(path.sep) ? BUILD_DIR : `${BUILD_DIR}${path.sep}`;

  server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    // Strictly return 404 outside /forge-iframe-subpath/ so relative base: './' assets & fonts are proven.
    if (!pathname.startsWith(SUBPATH_PREFIX)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found: outside /forge-iframe-subpath/');
      return;
    }

    let relativeSubpath: string;
    try {
      relativeSubpath = decodeURIComponent(pathname.slice(SUBPATH_PREFIX.length));
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('400 Bad Request');
      return;
    }

    const targetRel =
      relativeSubpath === '' || relativeSubpath.endsWith('/')
        ? path.join(relativeSubpath, 'index.html')
        : relativeSubpath;
    const resolvedFile = path.resolve(BUILD_DIR, targetRel);

    if (resolvedFile !== BUILD_DIR && !resolvedFile.startsWith(buildRootWithSep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden');
      return;
    }

    if (!fs.existsSync(resolvedFile) || !fs.statSync(resolvedFile).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`404 Not Found: ${pathname}`);
      return;
    }

    const ext = path.extname(resolvedFile).toLowerCase();
    const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
    const body = fs.readFileSync(resolvedFile);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    });
    res.end(body);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local subpath HTTP server');
  }
  serverOrigin = `http://127.0.0.1:${addr.port}`;
  subpathBaseUrl = `${serverOrigin}${SUBPATH_PREFIX}`;
});

test.afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('subpath static server enforces strict 404 outside /forge-iframe-subpath/ and relative base ./', async () => {
  const rootProbe = await fetch(`${serverOrigin}/`);
  expect(rootProbe.status).toBe(404);

  const rootAssetProbe = await fetch(`${serverOrigin}/index.html`);
  expect(rootAssetProbe.status).toBe(404);

  const subpathRes = await fetch(subpathBaseUrl);
  expect(subpathRes.status).toBe(200);
  const html = await subpathRes.text();
  expect(html).not.toMatch(/(?:src|href)=["']\/assets\//i);
});

for (const vp of PROJECT_PAGE_VIEWPORTS) {
  for (const theme of THEMES) {
    test(`projectPage ${vp.label} (${theme} mode) renders cleanly with 0px overflow, virtual link guard, and above-the-fold SCADA hierarchy`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const collectors = attachTelemetryCollectors(page, serverOrigin);

      await page.goto(`${subpathBaseUrl}?theme=${theme}`, { waitUntil: 'networkidle' });
      await page.evaluate(async () => {
        await document.fonts.ready;
      });

      await expect(page.locator('html')).toHaveAttribute('data-color-mode', theme);
      await expect(page.locator('html')).toHaveAttribute('data-standalone-preview', 'true');
      await expect(page.getByTestId('theme-toggle').first()).toBeVisible();

      // Mandatory 12px footer disclosure
      await expect(
        page
          .getByText(
            'Deterministic Forge SQL enforces physical safety (<100ms); Rovo & MCP plan remediation with connected context.',
          )
          .first(),
      ).toBeAttached();

      // Virtual Jira Link 404 Guard ([P0-1]): 0 broken /browse/WO-* links on virtual work orders
      await expect(page.locator('a[href*="/browse/WO-"]')).toHaveCount(0);
      await expect(page.getByTestId('virtual-badge-WO-103').first()).toBeAttached();

      // Zero horizontal overflow
      const overflowMetrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(
        overflowMetrics.scrollWidth,
        `${vp.label} (${theme}): scrollWidth (${overflowMetrics.scrollWidth}) <= innerWidth (${overflowMetrics.innerWidth})`,
      ).toBeLessThanOrEqual(overflowMetrics.innerWidth);

      if (vp.isDesktop) {
        const seedBtn = page.getByTestId('cta-seed-crisis');
        const driftBtn = page.getByTestId('cta-simulate-drift');
        await expect(seedBtn).toBeVisible();
        await expect(driftBtn).toBeVisible();

        const seedBox = await seedBtn.boundingBox();
        const driftBox = await driftBtn.boundingBox();
        expect(seedBox).not.toBeNull();
        expect(driftBox).not.toBeNull();
        expect(
          seedBox!.y + seedBox!.height,
          `${vp.label} (${theme}): cta-seed-crisis bottom <= 215px`,
        ).toBeLessThanOrEqual(215);
        expect(
          driftBox!.y + driftBox!.height,
          `${vp.label} (${theme}): cta-simulate-drift bottom <= 215px`,
        ).toBeLessThanOrEqual(215);

        // KPI #2 (2 Tripped · 1 Hold · 2 Clear) must render single-line without wrapping
        const kpiMatrix = page.getByTestId('kpi-verdict-matrix');
        await expect(kpiMatrix).toBeVisible();
        await expect(kpiMatrix).toContainText(/2\s*Tripped/i);
        await expect(kpiMatrix).toContainText(/1\s*Hold/i);
        await expect(kpiMatrix).toContainText(/2\s*Clear/i);

        const kpiBox = await kpiMatrix.boundingBox();
        expect(kpiBox).not.toBeNull();
        expect(
          kpiBox!.height,
          `KPI #2 verdict matrix must stay single-line (height=${kpiBox!.height}px)`,
        ).toBeLessThanOrEqual(40);
        expect(
          kpiBox!.y + kpiBox!.height,
          `Top command bar + KPI strip bottom (${kpiBox!.y + kpiBox!.height}px) must sit <= 215px`,
        ).toBeLessThanOrEqual(215);

        // Deduplicated Simulator Tab Header check (no duplicate stacked title)
        const duplicateSimTitles = await page.evaluate(() => {
          const panel =
            document.querySelector('[data-testid="instrument-tab-panel"]') || document.body;
          const matches = Array.from(panel.querySelectorAll('h1, h2, h3, h4, button, span, div')).filter(
            (el) => {
              if (el.children.length > 0 && el.tagName !== 'BUTTON') return false;
              const txt = (el.textContent || '').trim();
              return /^What-If\s+(?:Simulator|Physics)\s*\(<5ms\)$/i.test(txt);
            },
          );
          // Filter out nested span inside the tab button itself
          return matches.filter((el) => !matches.some((other) => other !== el && other.contains(el)))
            .length;
        });
        expect(
          duplicateSimTitles,
          'What-If tab header must appear once without duplicate stacked panel title',
        ).toBe(1);

        // Above-the-fold 2-column SCADA components check
        const woQueue = page.getByTestId('work-order-queue');
        await expect(woQueue).toBeVisible();
        const slider = page.getByTestId('slider-current-a');
        const simVerdict = page.getByTestId('simulator-verdict');
        await expect(slider).toBeVisible();
        await expect(simVerdict).toBeVisible();

        if (vp.height >= 900) {
          const queueBox = await woQueue.boundingBox();
          const sliderBox = await slider.boundingBox();
          const verdictBox = await simVerdict.boundingBox();
          expect(queueBox).not.toBeNull();
          expect(sliderBox).not.toBeNull();
          expect(verdictBox).not.toBeNull();
          expect(
            queueBox!.y + queueBox!.height,
            `1440x900 (${theme}): work-order-queue bottom (${queueBox!.y + queueBox!.height}) <= 895px`,
          ).toBeLessThanOrEqual(895);
          expect(
            sliderBox!.y + sliderBox!.height,
            `1440x900 (${theme}): slider-current-a bottom (${sliderBox!.y + sliderBox!.height}) <= 895px`,
          ).toBeLessThanOrEqual(895);

          const ganttTimeline = page.getByTestId('loto-gantt-timeline');
          await expect(ganttTimeline).toBeVisible();
          const ganttBox = await ganttTimeline.boundingBox();
          expect(ganttBox).not.toBeNull();
          expect(
            ganttBox!.y + ganttBox!.height,
            `1440x900 (${theme}): loto-gantt-timeline bottom (${ganttBox!.y + ganttBox!.height}) <= 895px`,
          ).toBeLessThanOrEqual(895);

          const schematicBottom = await page.evaluate(() => {
            const svgs = Array.from(document.querySelectorAll('svg'))
              .map((s) => s.getBoundingClientRect())
              .filter((r) => r.width >= 200 && r.height >= 80);
            return svgs.length > 0 ? svgs[0].bottom : null;
          });
          expect(schematicBottom).not.toBeNull();
          expect(schematicBottom!).toBeLessThanOrEqual(895);
        }
      }

      const proofFile = vp.proofNameByTheme[theme];
      if (proofFile) {
        await saveDualProofScreenshot(page, proofFile);
      }

      assertCleanTelemetry(collectors, `projectPage-${vp.label}-${theme}`);
    });
  }
}

for (const vp of ISSUE_PANEL_VIEWPORTS) {
  for (const theme of THEMES) {
    test(`issuePanel ${vp.label} (${theme} mode) renders 0px global header bloat, virtual link guard, and scopes strictly to WO-103`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const collectors = attachTelemetryCollectors(page, serverOrigin);

      await page.goto(
        `${subpathBaseUrl}?surface=issuePanel&issueKey=WO-103&theme=${theme}`,
        { waitUntil: 'networkidle' },
      );
      await page.evaluate(async () => {
        await document.fonts.ready;
      });

      await expect(page.locator('html')).toHaveAttribute('data-color-mode', theme);

      // Zero global Control Room header / preset / seed / drift / theme-toggle bloat
      await expect(page.getByTestId('cta-seed-crisis')).toHaveCount(0);
      await expect(page.getByTestId('cta-simulate-drift')).toHaveCount(0);
      await expect(page.getByTestId('preset-SUBSTATION_22KV')).toHaveCount(0);
      await expect(page.getByTestId('theme-toggle')).toHaveCount(0);

      // Virtual Jira Link 404 Guard on issuePanel
      await expect(page.locator('a[href*="/browse/WO-"]')).toHaveCount(0);
      await expect(page.getByTestId('virtual-badge-WO-103').first()).toBeAttached();

      // Strictly scoped to tripped WO-103
      await expect(page.locator('body')).toContainText('WO-103');
      await expect(page.locator('body')).toContainText('INTERLOCK_TRIPPED');
      await expect(page.getByTestId('ask-rovo-btn-WO-103').first()).toBeVisible();
      await expect(page.getByTestId('ask-rovo-btn-WO-103').first()).toContainText('WO-103');

      const primaryCta = page.getByTestId('issue-panel-primary-cta').first();
      await expect(primaryCta).toBeVisible();
      await expect(primaryCta).toContainText(/Remediate Conflict\s*&\s*Unlock PTW/i);

      // Zero horizontal overflow
      const overflowMetrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(
        overflowMetrics.scrollWidth,
        `issuePanel ${vp.label} (${theme}): scrollWidth (${overflowMetrics.scrollWidth}) <= innerWidth (${overflowMetrics.innerWidth})`,
      ).toBeLessThanOrEqual(overflowMetrics.innerWidth);

      if (vp.trippedProofTheme === theme && vp.trippedProofName) {
        await saveDualProofScreenshot(page, vp.trippedProofName);
      }

      assertCleanTelemetry(collectors, `issuePanel-WO103-${vp.label}-${theme}`);
    });
  }
}

test('cold-install jira:issuePanel auto-bootstrap (?state=cold) and Teamwork Graph Live KPI (?twg=live)', async ({
  page,
}) => {
  const collectors = attachTelemetryCollectors(page, serverOrigin);

  // 1. Cold-install jira:issuePanel auto-bootstrap ([P0-1])
  await page.setViewportSize({ width: 760, height: 520 });
  await page.goto(
    `${subpathBaseUrl}?surface=issuePanel&state=cold&issueKey=WO-103&theme=light`,
    { waitUntil: 'networkidle' },
  );
  await page.evaluate(() => document.fonts.ready);

  await expect(page.getByTestId('cta-seed-crisis')).toHaveCount(0);
  await expect(page.locator('body')).toContainText('WO-103');
  await expect(page.locator('body')).toContainText('INTERLOCK_TRIPPED');
  await expect(page.getByTestId('issue-panel-primary-cta').first()).toContainText(
    /Remediate Conflict\s*&\s*Unlock PTW/i,
  );
  await expect(page.locator('a[href*="/browse/WO-"]')).toHaveCount(0);

  // 2. Teamwork Graph Live KPI Indicator ([P1-1])
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${subpathBaseUrl}?theme=dark&twg=live`, {
    waitUntil: 'networkidle',
  });
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByTestId('kpi-telemetry-strip')).toContainText(/Teamwork Graph Live/i);

  assertCleanTelemetry(collectors, 'cold-bootstrap-and-twg-live');
});

test('issuePanel bound clear work order (WO-101) and unbound work order (PROJ-999) flows across 760x520 and 360x720', async ({
  page,
}) => {
  const collectors = attachTelemetryCollectors(page, serverOrigin);

  // 1. Clear work order WO-101 at 760x520 (Jira main issue column width)
  await page.setViewportSize({ width: 760, height: 520 });
  await page.goto(`${subpathBaseUrl}?surface=issuePanel&issueKey=WO-101&theme=light`, {
    waitUntil: 'networkidle',
  });
  await page.evaluate(() => document.fonts.ready);

  await expect(page.getByTestId('cta-seed-crisis')).toHaveCount(0);
  await expect(page.getByTestId('theme-toggle')).toHaveCount(0);
  await expect(page.locator('body')).toContainText('WO-101');
  await expect(page.locator('body')).toContainText('CLEAR_TO_ENERGIZE');
  await expect(page.locator('a[href*="/browse/WO-"]')).toHaveCount(0);

  const askRovo101 = page.getByTestId('ask-rovo-btn-WO-101').first();
  await expect(askRovo101).toBeVisible();
  await expect(askRovo101).toContainText('WO-101');
  await expect(page.getByTestId('ask-rovo-btn-WO-103')).toHaveCount(0);

  const clearPrimaryCta = page.getByTestId('issue-panel-primary-cta').first();
  await expect(clearPrimaryCta).toBeVisible();
  await expect(clearPrimaryCta).toContainText(/Issue\s*\/\s*View Official PTW/i);

  const visibleTextWo101 = await page.evaluate(() => document.body.innerText);
  expect(visibleTextWo101, 'Clear WO-101 must contain 0 occurrences of "Remediate"').not.toMatch(
    /Remediate/i,
  );

  // Clicking Issue / View Official PTW on already-clear WO-101 allows issuing/viewing PTW-2026-<HASH8>
  await clearPrimaryCta.click();
  const issueBtn101 = page.getByTestId('issue-ptw-cert');
  const certId101 = page.getByTestId('ptw-cert-id');
  if ((await issueBtn101.count()) > 0 && (await issueBtn101.isVisible())) {
    const hasCert =
      (await certId101.count()) > 0 &&
      (await certId101.isVisible()) &&
      /PTW-2026-[0-9A-F]{8}/.test((await certId101.textContent()) || '');
    if (!hasCert) {
      await expect(issueBtn101).toBeEnabled();
      await issueBtn101.click();
    }
  }
  await expect(certId101).toBeVisible();
  expect(((await certId101.textContent()) || '').trim()).toMatch(/PTW-2026-[0-9A-F]{8}/);

  // 2. Unbound work order PROJ-999 at 360x720 dark mode -> 1-Click Bind -> live evaluated verdict
  await page.setViewportSize({ width: 360, height: 720 });
  await page.goto(`${subpathBaseUrl}?surface=issuePanel&issueKey=PROJ-999&theme=dark`, {
    waitUntil: 'networkidle',
  });
  await page.evaluate(() => document.fonts.ready);

  await expect(page.getByTestId('cta-seed-crisis')).toHaveCount(0);
  const unboundCard = page.getByTestId('unbound-issue-card');
  await expect(unboundCard).toBeVisible();
  await expect(unboundCard).toContainText(/Unbound Work Order\s*\(PROJ-999\)/i);

  const quickBindBtn = page.getByTestId('cta-quick-bind-issue');
  await expect(quickBindBtn).toBeVisible();
  await expect(quickBindBtn).toContainText(/1-Click Bind PROJ-999 to Active Operating Envelope/i);
  await quickBindBtn.click();

  await expect(page.getByTestId('unbound-issue-card')).toHaveCount(0);
  await expect(page.locator('body')).toContainText('PROJ-999');
  await expect(page.locator('body')).toContainText(
    /CLEAR_TO_ENERGIZE|INTERLOCK_TRIPPED|HOLD_CALIBRATION/,
  );

  const overflow360 = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow360.scrollWidth).toBeLessThanOrEqual(overflow360.innerWidth);

  assertCleanTelemetry(collectors, 'issuePanel-WO101-and-PROJ999');
});

test('interactive SCADA cockpit: dynamic preset CTAs, above-the-fold SOP drift flip & gauge tick, <100ms slider, BindWorkOrderModal, Rovo advisor, and SHA-256 PTW proof PNG', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const collectors = attachTelemetryCollectors(page, serverOrigin);

  await page.goto(`${subpathBaseUrl}?theme=dark`, {
    waitUntil: 'networkidle',
  });
  await page.evaluate(async () => {
    await document.fonts.ready;
  });

  // 1. Live theme toggle verification (dark -> light -> dark)
  const themeToggle = page.getByTestId('theme-toggle').first();
  await expect(themeToggle).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-color-mode', 'dark');
  await themeToggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-color-mode', 'light');
  await themeToggle.click();
  await expect(page.locator('html')).toHaveAttribute('data-color-mode', 'dark');

  // 2. Dynamic Hero CTA labels across all 3 Industry Presets
  const seedCta = page.getByTestId('cta-seed-crisis');
  const driftCta = page.getByTestId('cta-simulate-drift');
  await expect(seedCta).toContainText(/1-Click Seed Live Substation Crisis/i);
  await expect(driftCta).toContainText(/280A\s*->\s*240A/i);

  await page.getByTestId('preset-MEGAWATT_EV_1MW').click();
  await expect(page.locator('body')).toContainText(/C-01|1MW|Megawatt|EV/i);
  await expect(seedCta).toContainText(/1-Click Seed 1MW EV Depot Crisis/i);
  const evDriftText = ((await driftCta.textContent()) || '').trim();
  expect(evDriftText).toMatch(/Simulate SOP Limit Drift/i);

  await page.getByTestId('preset-PHARMA_AUTOCLAVE').click();
  await expect(page.locator('body')).toContainText(/A-02|Pharma|Autoclave/i);
  await expect(seedCta).toContainText(/1-Click Seed Pharma Autoclave Crisis/i);

  await page.getByTestId('preset-SUBSTATION_22KV').click();
  await expect(page.locator('body')).toContainText(/B-04|22kV|Substation/i);
  await expect(seedCta).toContainText(/1-Click Seed Live Substation Crisis/i);

  // 3. 1-Click Seed & Simulate SOP Limit Drift (280A -> 240A) visibly flipping WO-102 above the fold + shifting SOP limit tick
  await seedCta.click();
  const woQueue = page.getByTestId('work-order-queue');
  await expect(woQueue).toBeVisible();
  await expect(woQueue).toContainText('WO-102');
  await expect(page.getByTestId('instrument-tab-panel')).toContainText(/280(?:\.0)?\s*A/i);

  const wo102BaselineClear = await page.evaluate(() => {
    const queue = document.querySelector('[data-testid="work-order-queue"]') || document.body;
    const nodes = Array.from(queue.querySelectorAll('[data-testid], tr, article, li, div'));
    return nodes.some((el) => {
      const txt = el.textContent || '';
      const rect = el.getBoundingClientRect();
      return (
        txt.includes('WO-102') &&
        !txt.includes('WO-103') &&
        txt.includes('CLEAR_TO_ENERGIZE') &&
        rect.bottom <= 895
      );
    });
  });
  expect(wo102BaselineClear, 'WO-102 starts CLEAR_TO_ENERGIZE above the fold (y <= 895)').toBe(true);

  await driftCta.click();

  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const queue = document.querySelector('[data-testid="work-order-queue"]') || document.body;
          const nodes = Array.from(queue.querySelectorAll('[data-testid], tr, article, li, div'));
          return nodes.some((el) => {
            const txt = el.textContent || '';
            const rect = el.getBoundingClientRect();
            return (
              txt.includes('WO-102') &&
              !txt.includes('WO-103') &&
              txt.includes('INTERLOCK_TRIPPED') &&
              rect.bottom <= 895
            );
          });
        }),
      { message: 'WO-102 must visibly flip to INTERLOCK_TRIPPED above the fold (y <= 895)' },
    )
    .toBe(true);
  await expect(page.getByTestId('instrument-tab-panel')).toContainText(/240(?:\.0)?\s*A/i);

  // Re-seed clean Bay B-04 baseline (280A SOP v1) before measuring What-If Slider 220A -> 310A
  await seedCta.click();
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const queue = document.querySelector('[data-testid="work-order-queue"]') || document.body;
        const nodes = Array.from(queue.querySelectorAll('[data-testid], tr, article, li, div'));
        return nodes.some(
          (el) =>
            el.textContent?.includes('WO-102') &&
            !el.textContent?.includes('WO-103') &&
            el.textContent?.includes('CLEAR_TO_ENERGIZE'),
        );
      }),
    )
    .toBe(true);

  // 4. Measure client-side What-If Slider (slider-current-a) 220 -> 310 A synchronous DOM verdict flip < 100ms
  await expect(page.getByTestId('slider-current-a')).toBeVisible();
  await expect(page.getByTestId('simulator-verdict')).toBeVisible();

  const sliderPerf = await page.evaluate(async () => {
    const slider = document.querySelector<HTMLInputElement>('[data-testid="slider-current-a"]');
    const verdictEl = document.querySelector<HTMLElement>('[data-testid="simulator-verdict"]');
    if (!slider || !verdictEl) {
      throw new Error('Missing slider-current-a or simulator-verdict testid');
    }

    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )?.set;
    if (!nativeValueSetter) {
      throw new Error('Missing HTMLInputElement.prototype.value setter');
    }

    const setSliderValue = (val: string) => {
      nativeValueSetter.call(slider, val);
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    };

    setSliderValue('220');
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const beforeVerdict = (verdictEl.textContent || '').trim();

    const t0 = performance.now();
    setSliderValue('310');

    if (!(verdictEl.textContent || '').includes('INTERLOCK_TRIPPED')) {
      await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          observer.disconnect();
          reject(
            new Error(
              `Timed out waiting for simulator-verdict to flip to INTERLOCK_TRIPPED (got: ${verdictEl.textContent})`,
            ),
          );
        }, 500);
        const observer = new MutationObserver(() => {
          if ((verdictEl.textContent || '').includes('INTERLOCK_TRIPPED')) {
            window.clearTimeout(timer);
            observer.disconnect();
            resolve();
          }
        });
        observer.observe(verdictEl, {
          childList: true,
          subtree: true,
          characterData: true,
        });
      });
    }

    const elapsedMs = performance.now() - t0;
    const afterVerdict = (verdictEl.textContent || '').trim();
    return { beforeVerdict, afterVerdict, elapsedMs };
  });

  console.log(`[GATE4_METRIC] whatIfSliderLatencyMs=${sliderPerf.elapsedMs.toFixed(3)}`);
  expect(sliderPerf.beforeVerdict).toContain('CLEAR_TO_ENERGIZE');
  expect(sliderPerf.afterVerdict).toContain('INTERLOCK_TRIPPED');
  expect(
    sliderPerf.elapsedMs,
    `What-If slider 220A -> 310A latency (${sliderPerf.elapsedMs.toFixed(3)}ms) must be < 100ms`,
  ).toBeLessThan(100);

  // Verify tabbed instrument panel switching (What-If Physics <-> SOP Envelope Registry)
  const sopRegistryTab = page.getByTestId('tab-sop-registry');
  const whatIfTab = page.getByTestId('tab-what-if-simulator');
  await expect(sopRegistryTab).toBeVisible();
  await expect(whatIfTab).toBeVisible();
  await sopRegistryTab.click();
  await expect(page.locator('body')).toContainText(/SOP|Envelope|280/i);
  await expect(page.getByTestId('instrument-tab-panel')).toContainText('MAX_CURRENT_A: 240');
  await whatIfTab.click();
  await expect(page.getByTestId('slider-current-a')).toBeVisible();

  // 5. BindWorkOrderModal binding new ticket OPS-404
  await page.getByTestId('cta-bind-work-order').click();
  await expect(page.getByTestId('bind-issue-key')).toBeVisible();
  await page.getByTestId('bind-issue-key').fill('OPS-404');
  await page.getByTestId('bind-summary').fill('Auxiliary Busbar Differential Relay Check');
  const bindCurrentInput = page.getByTestId('bind-current-a');
  if ((await bindCurrentInput.count()) > 0 && (await bindCurrentInput.isVisible())) {
    await bindCurrentInput.fill('195');
  }
  await page.getByTestId('bind-submit').click();
  await expect(page.getByText('OPS-404').first()).toBeVisible();

  // 6. 1-click Ask Rovo Safety Advisor trigger verification
  await page.getByTestId('ask-rovo-btn-WO-103').first().click();
  const rovoStatus = page.getByTestId('rovo-advisor-status').first();
  await expect(rovoStatus).toBeVisible();
  await expect(rovoStatus).toContainText(/Interlock Safety Advisor|rovo|advisor/i);

  // 7. Full Closed-Loop Remediation Drawer on WO-103 -> SHA-256 PTW-2026-<HASH8> + dual PTW proof PNGs
  await page.getByTestId('open-ptw-drawer-WO-103').first().click();
  const applyRemediationBtn = page.getByTestId('apply-safe-remediation');
  await expect(applyRemediationBtn).toBeVisible();
  await applyRemediationBtn.click();

  const certIdLocator = page.getByTestId('ptw-cert-id');
  const issueCertBtn = page.getByTestId('issue-ptw-cert');
  if ((await issueCertBtn.count()) > 0 && (await issueCertBtn.isVisible())) {
    const alreadyHasCert =
      (await certIdLocator.count()) > 0 &&
      (await certIdLocator.isVisible()) &&
      /PTW-2026-[0-9A-F]{8}/.test((await certIdLocator.textContent()) || '');
    if (!alreadyHasCert) {
      await expect(issueCertBtn).toBeEnabled();
      await issueCertBtn.click();
    }
  }

  await expect(certIdLocator).toBeVisible();
  const certShaLocator = page.getByTestId('ptw-cert-sha256');
  await expect(certShaLocator).toBeVisible();

  const rawCertIdText = ((await certIdLocator.textContent()) || '').trim();
  const rawShaText = ((await certShaLocator.textContent()) || '').trim();

  const certIdMatch = rawCertIdText.match(/PTW-2026-[0-9A-F]{8}/);
  expect(
    certIdMatch,
    `Expected PTW certificate matching /^PTW-2026-[0-9A-F]{8}$/ inside "${rawCertIdText}"`,
  ).not.toBeNull();
  const certId = certIdMatch![0];
  expect(certId).toMatch(/^PTW-2026-[0-9A-F]{8}$/);

  const shaMatch = rawShaText.match(/[0-9a-fA-F]{64}/);
  expect(shaMatch, `Expected 64-hex SHA-256 digest inside "${rawShaText}"`).not.toBeNull();
  const certSha256 = shaMatch![0];
  expect(certSha256).toMatch(/^[0-9a-fA-F]{64}$/);

  console.log(`[GATE4_METRIC] ptwCertId=${certId} ptwSha256=${certSha256}`);

  await saveDualProofScreenshot(page, 'ptw-certificate-1440x900-dark.png');

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const allNodes = Array.from(
          document.querySelectorAll('[data-testid], tr, article, li, div, section, aside'),
        );
        return allNodes.some(
          (el) =>
            el.textContent?.includes('WO-103') && el.textContent?.includes('CLEAR_TO_ENERGIZE'),
        );
      }),
    )
    .toBe(true);

  assertCleanTelemetry(collectors, 'interactive-1440x900-dark');
});

test('sensor-tolerance current breach (276.5 A and 276.0 A under 280.0 A ± 2.0% SUBSTATION_22KV) displays <= 0.0% headroom, breach reason, and red danger gauge fill in IssuePanelCompactStrip', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const collectors = attachTelemetryCollectors(page, serverOrigin);

  await page.goto(`${subpathBaseUrl}?theme=dark`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);

  // Ensure baseline 22kV Substation Bay B-04 (280.0 A ± 2.0% tolerance) is active
  await page.getByTestId('cta-seed-crisis').click();

  // 1. Bind WO-2765 at 276.5 A (worst-case 276.5 * 1.02 = 282.03 A > 280.0 A -> -0.7% headroom <= 0.0%)
  await page.getByTestId('cta-bind-work-order').click();
  await expect(page.getByTestId('bind-issue-key')).toBeVisible();
  await page.getByTestId('bind-issue-key').fill('WO-2765');
  await page.getByTestId('bind-summary').fill('Sensor Tolerance Current Boundary Check (276.5 A)');
  await page.getByTestId('bind-current-a').fill('276.5');
  await page.getByTestId('bind-submit').click();

  const wo2765Row = page.getByTestId('wo-row-WO-2765');
  await expect(wo2765Row).toBeVisible();
  await expect(page.getByTestId('verdict-WO-2765')).toHaveText('INTERLOCK_TRIPPED');
  await expect(wo2765Row).toContainText('-0.7% headroom');
  await expect(wo2765Row).toContainText('Phase current exceeds sensor-derated SOP limit');

  // 2. Bind WO-276 at 276.0 A (nominal < 280.0 A, but worst-case 276.0 * 1.02 = 281.52 A > 280.0 A -> -0.5% headroom)
  await page.getByTestId('cta-bind-work-order').click();
  await expect(page.getByTestId('bind-issue-key')).toBeVisible();
  await page.getByTestId('bind-issue-key').fill('WO-276');
  await page.getByTestId('bind-summary').fill('Sensor Tolerance Current Boundary Check (276.0 A)');
  await page.getByTestId('bind-current-a').fill('276.0');
  await page.getByTestId('bind-submit').click();

  const wo276Row = page.getByTestId('wo-row-WO-276');
  await expect(wo276Row).toBeVisible();
  await expect(page.getByTestId('verdict-WO-276')).toHaveText('INTERLOCK_TRIPPED');
  await expect(wo276Row).toContainText('-0.5% headroom');
  await expect(wo276Row).toContainText('Current limit breach');
  await expect(wo276Row).toContainText('281.5A incl. ±2% tol');

  // Switch to IssuePanelCompactStrip (?view=issue-panel&issueKey=WO-2765) at 800x520
  await page.setViewportSize({ width: 800, height: 520 });
  await page.evaluate((nextSearch) => {
    window.history.pushState({}, '', `${window.location.pathname}${nextSearch}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new CustomEvent('ilock:urlchange'));
  }, '?view=issue-panel&issueKey=WO-2765&theme=dark');

  const boundCard2765 = page.getByTestId('bound-issue-card-WO-2765');
  await expect(boundCard2765).toBeVisible();
  await expect(page.getByTestId('verdict-WO-2765')).toHaveText('INTERLOCK_TRIPPED');
  await expect(boundCard2765).toContainText('-0.7%');
  await expect(boundCard2765).toContainText('Phase current exceeds sensor-derated SOP limit');
  await expect(page.getByTestId('issue-load-gauge-fill')).toHaveAttribute(
    'fill',
    'var(--ds-background-danger-bold)',
  );

  // Switch to WO-276 via ?moduleKey=interlockforge-jira-issue-panel
  await page.setViewportSize({ width: 760, height: 520 });
  await page.evaluate((nextSearch) => {
    window.history.pushState({}, '', `${window.location.pathname}${nextSearch}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new CustomEvent('ilock:urlchange'));
  }, '?moduleKey=interlockforge-jira-issue-panel&issueKey=WO-276&theme=dark');

  const boundCard = page.getByTestId('bound-issue-card-WO-276');
  await expect(boundCard).toBeVisible();
  await expect(page.getByTestId('verdict-WO-276')).toHaveText('INTERLOCK_TRIPPED');
  await expect(boundCard).toContainText('100.5%');
  await expect(boundCard).toContainText('-1.5 A');
  await expect(boundCard).toContainText('-0.5%');

  const gaugeFill = page.getByTestId('issue-load-gauge-fill');
  await expect(gaugeFill).toHaveAttribute('fill', 'var(--ds-background-danger-bold)');
  const fillWidth = Number(await gaugeFill.getAttribute('width'));
  const limitMarkerX = Math.round((100 / 130) * 400);
  expect(fillWidth, 'Worst-case 100.5% gauge bar width must exceed 100% limit marker').toBeGreaterThan(
    limitMarkerX,
  );

  // Also verify direct fresh navigation via ?moduleKey=interlockforge-jira-issue-panel&issueKey=WO-103 renders issuePanel cleanly
  await page.goto(
    `${subpathBaseUrl}?moduleKey=interlockforge-jira-issue-panel&issueKey=WO-103&theme=light`,
    { waitUntil: 'networkidle' },
  );
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByTestId('cta-seed-crisis')).toHaveCount(0);
  await expect(page.getByTestId('bound-issue-card-WO-103')).toBeVisible();
  await expect(page.getByTestId('issue-load-gauge-fill')).toHaveAttribute(
    'fill',
    'var(--ds-background-danger-bold)',
  );

  assertCleanTelemetry(collectors, 'sensor-tolerance-current-breach-276A');
});

test('800x520 Jira Issue Panel (?view=issue-panel) expands .issue-panel-shell >= 760px when PermitToWorkDrawer opens and collapses cleanly (< 520px) on close', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 520 });
  const collectors = attachTelemetryCollectors(page, serverOrigin);

  await page.goto(`${subpathBaseUrl}?view=issue-panel&issueKey=WO-103&theme=dark`, {
    waitUntil: 'networkidle',
  });
  await page.evaluate(() => document.fonts.ready);

  await expect(page.getByTestId('cta-seed-crisis')).toHaveCount(0);
  const shell = page.locator('.issue-panel-shell');
  await expect(shell).toBeVisible();
  await expect(shell).not.toHaveClass(/issue-panel-modal-open/);

  const closedBox = await shell.boundingBox();
  expect(closedBox).not.toBeNull();
  expect(
    closedBox!.height,
    `Compact closed .issue-panel-shell height (${closedBox!.height}px) must be < 520px`,
  ).toBeLessThan(520);

  // Open PermitToWorkDrawer -> .issue-panel-shell expands to >= 760px
  await page.getByTestId('issue-panel-primary-cta').click();
  const drawerDialog = page.getByRole('dialog');
  await expect(drawerDialog).toBeVisible();
  await expect(shell).toHaveClass(/issue-panel-modal-open/);

  const expandedBox = await shell.boundingBox();
  expect(expandedBox).not.toBeNull();
  expect(
    expandedBox!.height,
    `Expanded .issue-panel-shell height (${expandedBox!.height}px) must be >= 760px`,
  ).toBeGreaterThanOrEqual(760);

  // Close PermitToWorkDrawer -> .issue-panel-shell collapses cleanly back < 520px
  await drawerDialog.getByRole('button', { name: 'Close' }).click();
  await expect(drawerDialog).toHaveCount(0);
  await expect(shell).not.toHaveClass(/issue-panel-modal-open/);

  const collapsedBox = await shell.boundingBox();
  expect(collapsedBox).not.toBeNull();
  expect(
    collapsedBox!.height,
    `Collapsed .issue-panel-shell height (${collapsedBox!.height}px) must return < 520px`,
  ).toBeLessThan(520);

  const overflow800 = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow800.scrollWidth).toBeLessThanOrEqual(overflow800.innerWidth);

  assertCleanTelemetry(collectors, 'issue-panel-800x520-iframe-expansion');
});

test('Custom 40 A envelope scales WhatIfEnvelopeSimulator slider down to <= 10 A, defaults BindWorkOrderModal to 29 A, and updates re-bound issueKey in place (1 row, 0 self-collision)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const collectors = attachTelemetryCollectors(page, serverOrigin);

  await page.goto(`${subpathBaseUrl}?theme=dark`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);

  await page.getByTestId('cta-custom-envelope').click();
  await expect(page.getByTestId('custom-env-site-code')).toBeVisible();
  await page.getByTestId('custom-env-site-code').fill('BAY-MICRO-40A-TEST');
  await page.getByTestId('custom-env-title').fill('40A Microgrid Feeder Test Envelope');
  await page.getByTestId('custom-env-max-current-a').fill('40');
  await page
    .locator('#custom-env-isolations')
    .fill('ASSET-CUST-CB1, ASSET-CUST-CB1, ASSET-CUST-ES1');
  await page.getByTestId('custom-env-submit').click();

  // Verify dynamic WhatIfEnvelopeSimulator slider bounds on 40 A envelope
  const slider = page.getByTestId('slider-current-a');
  await expect(slider).toBeVisible();
  const minAttr = Number(await slider.getAttribute('min'));
  const maxAttr = Number(await slider.getAttribute('max'));
  const defaultSliderVal = Number(await slider.inputValue());
  expect(minAttr, `40A envelope slider min (${minAttr}) must be <= 10 A`).toBeLessThanOrEqual(10);
  expect(maxAttr, `40A envelope slider max (${maxAttr}) must scale around 54 A`).toBeLessThanOrEqual(
    100,
  );
  expect(defaultSliderVal).toBe(29);
  await expect(page.getByTestId('simulator-verdict')).toHaveText('CLEAR_TO_ENERGIZE');

  // Sweep slider down to <= 10 A (e.g. 8 A)
  await page.evaluate(() => {
    const el = document.querySelector<HTMLInputElement>('[data-testid="slider-current-a"]');
    if (!el) throw new Error('Missing slider-current-a');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(el, '8');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(Number(await slider.inputValue())).toBeLessThanOrEqual(10);
  await expect(page.getByTestId('simulator-verdict')).toHaveText('CLEAR_TO_ENERGIZE');

  // Open BindWorkOrderModal -> default current must be '29' (29 A)
  await page.getByTestId('cta-bind-work-order').click();
  const bindCurrent = page.getByTestId('bind-current-a');
  await expect(bindCurrent).toBeVisible();
  await expect(bindCurrent).toHaveValue('29');
  await page.getByTestId('bind-issue-key').fill('MICRO-404');
  await page.getByTestId('bind-summary').fill('40A Microgrid Initial Safe Bind');
  await page.getByTestId('bind-submit').click();

  await expect(page.getByTestId('wo-row-MICRO-404')).toHaveCount(1);
  await expect(page.getByTestId('verdict-MICRO-404')).toHaveText('CLEAR_TO_ENERGIZE');
  // Deduplicated requiredIsolations -> strictly 2 equipment dock buttons
  await expect(page.locator('.equipment-dock-btn')).toHaveCount(2);

  // Re-bind the exact same issueKey MICRO-404 -> updates in place (strictly 1 row, 0 self-collision)
  await page.getByTestId('cta-bind-work-order').click();
  await page.getByTestId('bind-issue-key').fill('MICRO-404');
  await page.getByTestId('bind-summary').fill('40A Microgrid Updated Safe Re-Bind');
  await page.getByTestId('bind-current-a').fill('25');
  await page.getByTestId('bind-submit').click();

  await expect(page.getByTestId('wo-row-MICRO-404')).toHaveCount(1);
  await expect(page.getByTestId('verdict-MICRO-404')).toHaveText('CLEAR_TO_ENERGIZE');
  await expect(page.getByTestId('wo-row-MICRO-404')).toContainText(
    '40A Microgrid Updated Safe Re-Bind',
  );

  assertCleanTelemetry(collectors, 'custom-40a-slider-and-inplace-rebind');
});

test('BaySchematicSvg nominal 22.00 kV & ARMED REL-204, WO-105 prompt-injection guard, and persisted 2-click PermitToWorkDrawer flow with reopen checklist', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const collectors = attachTelemetryCollectors(page, serverOrigin);

  await page.goto(`${subpathBaseUrl}?theme=dark`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);

  // 1. BaySchematicSvg shows 22.00 kV nominal bus voltage (not 23.50 kV ceiling) and ARMED on REL-204
  const schematicSvg = page.locator('svg.schematic-svg');
  await expect(schematicSvg).toBeVisible();
  await expect(schematicSvg).toContainText('BUS A · 22.00 kV (SUB-BAY-B04)');
  await expect(schematicSvg).toContainText('V-BUS: 22.00 kV');
  await expect(schematicSvg).not.toContainText('23.50 kV');

  const dockStrip = page.locator('.equipment-dock-strip');
  await expect(dockStrip.locator('.equipment-dock-btn', { hasText: 'REL-204' })).toContainText(
    'ARMED',
  );
  await expect(dockStrip.locator('.equipment-dock-btn', { hasText: 'CB-204' })).toContainText(
    'LOTO',
  );
  await expect(dockStrip.locator('.equipment-dock-btn', { hasText: 'ES-204' })).toContainText(
    'ISOLATED',
  );

  // 2. WO-105 surfaces prompt-injection blocked badge & drawer callout
  await expect(page.getByTestId('prompt-injection-badge-WO-105')).toBeVisible();
  await page.getByTestId('open-ptw-drawer-WO-105').click();
  const drawerDialog = page.getByRole('dialog');
  await expect(drawerDialog).toBeVisible();
  await expect(page.getByTestId('prompt-injection-callout')).toBeVisible();
  await drawerDialog.getByRole('button', { name: 'Close' }).click();
  await expect(drawerDialog).toHaveCount(0);

  // 3. Persisted 2-click remediation sequence on tripped WO-103
  await expect(page.getByTestId('verdict-WO-103')).toHaveText('INTERLOCK_TRIPPED');
  await page.getByTestId('open-ptw-drawer-WO-103').click();
  await expect(drawerDialog).toBeVisible();
  await expect(page.getByTestId('ptw-drawer-verdict')).toHaveText('INTERLOCK_TRIPPED');

  const applyBtn = page.getByTestId('apply-safe-remediation');
  const issueBtn = page.getByTestId('issue-ptw-cert');
  await expect(applyBtn).toBeVisible();
  await expect(applyBtn).toBeEnabled();
  await expect(issueBtn).toBeDisabled();

  // Click 1: persists CLEAR_TO_ENERGIZE (permitCertId: null), keeps apply-safe-remediation visible & disabled as 'Applied — Ready to Issue PTW', enables issue-ptw-cert
  await applyBtn.click();
  await expect(page.getByTestId('ptw-drawer-verdict')).toHaveText('CLEAR_TO_ENERGIZE');
  await expect(page.getByTestId('verdict-WO-103')).toHaveText('CLEAR_TO_ENERGIZE');
  await expect(applyBtn).toBeVisible();
  await expect(applyBtn).toBeDisabled();
  await expect(applyBtn).toHaveText('Applied — Ready to Issue PTW');
  await expect(issueBtn).toBeEnabled();

  // Click 2: issues SHA-256 PTW-2026-<HASH8>, hides remediation box, disables issue-ptw-cert as 'PTW Certificate Sealed'
  await issueBtn.click();

  const certIdEl = page.getByTestId('ptw-cert-id');
  const certShaEl = page.getByTestId('ptw-cert-sha256');
  await expect(certIdEl).toBeVisible();
  await expect(certShaEl).toBeVisible();
  const sealedCertId = ((await certIdEl.textContent()) || '').trim();
  const sealedSha256 = ((await certShaEl.textContent()) || '').trim();
  expect(sealedCertId).toMatch(/^PTW-2026-[0-9A-F]{8}$/);
  expect(sealedSha256).toMatch(/^[0-9a-f]{64}$/i);

  await expect(applyBtn).toHaveCount(0);
  await expect(issueBtn).toBeDisabled();
  await expect(issueBtn).toContainText('PTW Certificate Sealed');

  const checklistTable = drawerDialog.locator('table.headroom-table');
  await expect(checklistTable).toBeVisible();
  await expect(checklistTable).toContainText('ASSET-CB-204');
  await expect(checklistTable).toContainText('ASSET-ES-204');
  await expect(checklistTable).toContainText('ASSET-REL-204');
  await expect(checklistTable).toContainText('Verified Open & Locked');
  await expect(checklistTable).toContainText('Armed & Calibrated');

  // 4. Close drawer, reopen PTW drawer on certified WO-103, and verify sealed button + checklist remain visible
  await drawerDialog.getByRole('button', { name: 'Close' }).click();
  await expect(drawerDialog).toHaveCount(0);

  await page.getByTestId('open-ptw-drawer-WO-103').click();
  await expect(drawerDialog).toBeVisible();
  await expect(page.getByTestId('apply-safe-remediation')).toHaveCount(0);
  await expect(page.getByTestId('ptw-cert-id')).toHaveText(sealedCertId);
  await expect(page.getByTestId('ptw-cert-sha256')).toHaveText(sealedSha256);

  await expect(checklistTable).toBeVisible();
  await expect(checklistTable).toContainText('Verified Open & Locked');
  await expect(checklistTable).toContainText('Armed & Calibrated');

  await expect(issueBtn).toBeDisabled();
  await expect(issueBtn).toContainText('PTW Certificate Sealed');
  const disabledOpacity = await issueBtn.evaluate((el) => getComputedStyle(el).opacity);
  expect(disabledOpacity).toBe('1');

  assertCleanTelemetry(collectors, 'schematic-22kv-armed-and-2click-sealed-ptw');
});
