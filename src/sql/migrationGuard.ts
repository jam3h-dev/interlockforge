import { migrationRunner } from '@forge/sql';
import { enqueueInterlockSchemaMigrations, type MigrationRunnerAdapter } from './schema';

export interface TenantInstallationContext {
  installContext?: string | null;
  cloudId?: string | null;
  jira?: {
    cloudId?: string | null;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

const inFlightMigrations = new Map<string, Promise<void>>();
const initializedTenants = new Set<string>();

let defaultMigrationRunnerOverride: MigrationRunnerAdapter | null = null;

export function setDefaultMigrationRunnerForTests(
  runner: MigrationRunnerAdapter | null
): void {
  defaultMigrationRunnerOverride = runner;
}

export function resolveInstallationKey(
  context?: TenantInstallationContext | null
): string {
  const jiraCloudId =
    context &&
    typeof (context as Record<string, unknown>).jira === 'object' &&
    (context as Record<string, unknown>).jira !== null
      ? ((context as Record<string, unknown>).jira as Record<string, unknown>)
          .cloudId
      : undefined;

  const candidates: unknown[] = [
    context?.installContext,
    context?.cloudId,
    jiraCloudId,
  ];

  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
  }

  return 'local-test-tenant';
}

const MISSING_TABLE_PATTERN = /\b1146\b|ER_NO_SUCH_TABLE|doesn't exist/i;

export function isTiDbMissingTableError(error: unknown): boolean {
  if (!error) {
    return false;
  }

  const seen = new Set<unknown>();
  const queue: unknown[] = [error];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (typeof current === 'string') {
      if (MISSING_TABLE_PATTERN.test(current)) {
        return true;
      }
      continue;
    }

    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>;
      const codes = [rec.code, rec.errno, rec.errorCode];
      if (
        codes.some(
          (code) =>
            code === 1146 || code === '1146' || code === 'ER_NO_SUCH_TABLE'
        )
      ) {
        return true;
      }

      const stringProps = [
        rec.message,
        rec.sqlMessage,
        rec.responseText,
        rec.detail,
      ];
      for (const prop of stringProps) {
        if (typeof prop === 'string' && MISSING_TABLE_PATTERN.test(prop)) {
          return true;
        }
      }

      const nestedObjects = [
        rec.cause,
        rec.context,
        rec.debug,
        rec.details,
        rec.error,
        rec.sqlError,
        rec.originalError,
      ];
      for (const nested of nestedObjects) {
        if (nested && !seen.has(nested)) {
          queue.push(nested);
        }
      }
    }
  }

  return false;
}

export async function ensureTenantSchema(
  context?: TenantInstallationContext | null,
  runnerOverride?: MigrationRunnerAdapter
): Promise<void> {
  const installationKey = resolveInstallationKey(context);
  if (initializedTenants.has(installationKey)) {
    return;
  }

  const existing = inFlightMigrations.get(installationKey);
  if (existing) {
    await existing;
    return;
  }

  const activeRunner =
    runnerOverride ?? defaultMigrationRunnerOverride ?? migrationRunner;

  const migrationPromise = (async () => {
    const runner = enqueueInterlockSchemaMigrations(activeRunner);
    await runner.run();
    initializedTenants.add(installationKey);
  })();

  inFlightMigrations.set(installationKey, migrationPromise);

  try {
    await migrationPromise;
  } finally {
    if (inFlightMigrations.get(installationKey) === migrationPromise) {
      inFlightMigrations.delete(installationKey);
    }
  }
}

export async function withTenantSchemaRetry<T>(
  context: TenantInstallationContext | null | undefined,
  operation: () => Promise<T>,
  runnerOverride?: MigrationRunnerAdapter
): Promise<T> {
  await ensureTenantSchema(context, runnerOverride);

  try {
    return await operation();
  } catch (error) {
    if (!isTiDbMissingTableError(error)) {
      throw error;
    }

    const installationKey = resolveInstallationKey(context);
    initializedTenants.delete(installationKey);
    inFlightMigrations.delete(installationKey);

    await ensureTenantSchema(context, runnerOverride);
    return await operation();
  }
}

export function getMigrationGuardSnapshot(): {
  initializedTenantKeys: string[];
  inFlightTenantKeys: string[];
} {
  return {
    initializedTenantKeys: Array.from(initializedTenants),
    inFlightTenantKeys: Array.from(inFlightMigrations.keys()),
  };
}

export function resetMigrationGuardForTests(): void {
  inFlightMigrations.clear();
  initializedTenants.clear();
  defaultMigrationRunnerOverride = null;
}
