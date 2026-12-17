import { migrationRunner } from '@forge/sql';

export interface MigrationRunnerAdapter {
  enqueue(stepName: string, sqlStatement: string): MigrationRunnerAdapter;
  run(): Promise<unknown>;
}

export const SCHEMA_TABLE_NAMES = [
  'sop_envelopes',
  'sop_revisions',
  'equipment_assets',
  'work_order_interlocks',
  'interlock_events',
] as const;

export const CREATE_SOP_ENVELOPES_SQL = `
CREATE TABLE IF NOT EXISTS sop_envelopes (
  envelope_id VARCHAR(64) NOT NULL PRIMARY KEY,
  site_code VARCHAR(64) NOT NULL,
  title VARCHAR(255) NOT NULL,
  industry_preset VARCHAR(64) NOT NULL,
  sop_version INT NOT NULL,
  max_current_ma DECIMAL(18,4) NOT NULL,
  min_voltage_mv DECIMAL(18,4) NOT NULL,
  max_voltage_mv DECIMAL(18,4) NOT NULL,
  min_temp_centi_c DECIMAL(18,4) NOT NULL,
  max_temp_centi_c DECIMAL(18,4) NOT NULL,
  temp_tolerance_floor_centi_c DECIMAL(18,4) NOT NULL DEFAULT 100.0000,
  sensor_tolerance_pct DECIMAL(18,4) NOT NULL,
  cooldown_ms BIGINT NOT NULL,
  required_isolations TEXT NOT NULL,
  owner_team_ari VARCHAR(255) NOT NULL,
  confluence_page_id VARCHAR(64) DEFAULT NULL,
  updated_at_utc BIGINT NOT NULL,
  INDEX idx_sop_envelopes_preset_updated (industry_preset, updated_at_utc),
  INDEX idx_sop_envelopes_page_updated (confluence_page_id, updated_at_utc)
)`.trim();

export const CREATE_SOP_REVISIONS_SQL = `
CREATE TABLE IF NOT EXISTS sop_revisions (
  revision_id VARCHAR(64) NOT NULL PRIMARY KEY,
  envelope_id VARCHAR(64) NOT NULL,
  sop_version INT NOT NULL,
  max_current_ma DECIMAL(18,4) NOT NULL,
  change_reason TEXT NOT NULL,
  changed_by VARCHAR(128) NOT NULL,
  source_mode VARCHAR(64) NOT NULL,
  created_at_utc BIGINT NOT NULL,
  INDEX idx_sop_revisions_envelope_ver (envelope_id, sop_version)
)`.trim();

export const CREATE_EQUIPMENT_ASSETS_SQL = `
CREATE TABLE IF NOT EXISTS equipment_assets (
  asset_id VARCHAR(64) NOT NULL PRIMARY KEY,
  envelope_id VARCHAR(64) NOT NULL,
  asset_name VARCHAR(255) NOT NULL,
  asset_role VARCHAR(128) NOT NULL,
  is_isolated TINYINT NOT NULL DEFAULT 0,
  loto_lock_active TINYINT NOT NULL DEFAULT 0,
  loto_holder_wo VARCHAR(64) DEFAULT NULL,
  loto_start_utc BIGINT NOT NULL DEFAULT 0,
  loto_end_utc BIGINT NOT NULL DEFAULT 0,
  calibration_cert_id VARCHAR(128) NOT NULL,
  calibration_expires_at_utc BIGINT NOT NULL,
  updated_at_utc BIGINT NOT NULL,
  INDEX idx_equipment_assets_envelope_loto (envelope_id, loto_lock_active)
)`.trim();

export const CREATE_WORK_ORDER_INTERLOCKS_SQL = `
CREATE TABLE IF NOT EXISTS work_order_interlocks (
  work_order_id VARCHAR(64) NOT NULL PRIMARY KEY,
  issue_key VARCHAR(64) NOT NULL,
  envelope_id VARCHAR(64) NOT NULL,
  summary VARCHAR(512) NOT NULL,
  bound_sop_version INT NOT NULL,
  planned_current_ma DECIMAL(18,4) NOT NULL,
  planned_voltage_mv DECIMAL(18,4) NOT NULL,
  planned_temp_centi_c DECIMAL(18,4) NOT NULL,
  window_start_utc BIGINT NOT NULL,
  window_end_utc BIGINT NOT NULL,
  holds_loto_lock TINYINT NOT NULL DEFAULT 0,
  is_virtual TINYINT NOT NULL DEFAULT 0,
  untrusted_notes TEXT NOT NULL,
  verdict VARCHAR(32) NOT NULL,
  reasons TEXT NOT NULL,
  permit_cert_id VARCHAR(64) DEFAULT NULL,
  permit_sha256 VARCHAR(128) DEFAULT NULL,
  last_event_digest VARCHAR(128) DEFAULT NULL,
  updated_at_utc BIGINT NOT NULL,
  INDEX idx_work_orders_envelope_verdict (envelope_id, verdict),
  INDEX idx_work_orders_issue_updated (issue_key, updated_at_utc)
)`.trim();

export const CREATE_INTERLOCK_EVENTS_SQL = `
CREATE TABLE IF NOT EXISTS interlock_events (
  event_id VARCHAR(64) NOT NULL PRIMARY KEY,
  issue_key VARCHAR(64) NOT NULL,
  envelope_id VARCHAR(64) NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  verdict VARCHAR(32) NOT NULL,
  semantic_digest VARCHAR(128) NOT NULL,
  detail_json TEXT NOT NULL,
  created_at_utc BIGINT NOT NULL,
  INDEX idx_interlock_events_envelope_created (envelope_id, created_at_utc),
  INDEX idx_interlock_events_issue_created (issue_key, created_at_utc)
)`.trim();

export const INTERLOCK_SCHEMA_MIGRATIONS: ReadonlyArray<{
  readonly stepName: string;
  readonly sqlStatement: string;
}> = [
  { stepName: 'v001_create_sop_envelopes', sqlStatement: CREATE_SOP_ENVELOPES_SQL },
  { stepName: 'v002_create_sop_revisions', sqlStatement: CREATE_SOP_REVISIONS_SQL },
  { stepName: 'v003_create_equipment_assets', sqlStatement: CREATE_EQUIPMENT_ASSETS_SQL },
  { stepName: 'v004_create_work_order_interlocks', sqlStatement: CREATE_WORK_ORDER_INTERLOCKS_SQL },
  { stepName: 'v005_create_interlock_events', sqlStatement: CREATE_INTERLOCK_EVENTS_SQL },
];

const enqueuedRunners = new WeakSet<MigrationRunnerAdapter>();

export function enqueueInterlockSchemaMigrations(
  runner: MigrationRunnerAdapter = migrationRunner
): MigrationRunnerAdapter {
  if (enqueuedRunners.has(runner)) {
    return runner;
  }
  enqueuedRunners.add(runner);
  runner.enqueue('v001_create_sop_envelopes', CREATE_SOP_ENVELOPES_SQL);
  runner.enqueue('v002_create_sop_revisions', CREATE_SOP_REVISIONS_SQL);
  runner.enqueue('v003_create_equipment_assets', CREATE_EQUIPMENT_ASSETS_SQL);
  runner.enqueue('v004_create_work_order_interlocks', CREATE_WORK_ORDER_INTERLOCKS_SQL);
  runner.enqueue('v005_create_interlock_events', CREATE_INTERLOCK_EVENTS_SQL);
  return runner;
}
