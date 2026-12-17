export { connectionsFromEnv, driverKind } from './connections.ts'
export { openDriver, type DriverOptions } from './drivers/index.ts'
export { backtick, mysqlDriver, mysqlLiteral } from './drivers/mysql.ts'
export { sqliteDriver, sqliteLiteral, sqlitePath, type SqliteOptions } from './drivers/sqlite.ts'
export {
  pgliteDriver,
  type PGliteLike,
  type PGliteOptions,
  type PGliteQueryable,
} from './drivers/pglite.ts'
export { postgresDriver, type PostgresModules, type PostgresOptions } from './drivers/postgres.ts'
export { literal as literalPostgres, quote as quotePostgres } from './drivers/postgres-catalog.ts'
export { ConnectionError, DbAdminError, QueryError } from './errors.ts'
export { EXPORT_TYPES, exportStream, type ExportBatch } from './export.ts'
export {
  createDbAdmin,
  CSRF_HEADER,
  DEFAULT_LIMITS,
  type DbAdmin,
  type DbAdminOptions,
  type DbAdminRoute,
} from './handler.ts'
export { ROUTES } from './routes.ts'
export { renderAsset, renderIndex, type UiAssets, type UiConfig, type UiView } from './ui.ts'
export type * from './types.ts'
// Types only: the backup code itself loads on the first backup or restore.
export type { BackupOptions } from './backup/api.ts'
export type { SchemaChoice } from './backup/dump.ts'
export type { BackupHeader, BackupSummary } from './backup/format.ts'
export type { PgTool } from './backup/pg-tools.ts'
export type { RestorePlan, RestoreResult } from './backup/restore.ts'
// Types only: a create's code loads on the first create request.
export type {
  CreateCollation,
  CreateColumn,
  CreateColumnType,
  CreateDatabase,
  CreateDefault,
  CreateDone,
  CreateGrant,
  CreateListedDatabase,
  CreateLists,
  CreateMake,
  CreateMay,
  CreateNote,
  CreateOptions,
  CreateOutcome,
  CreatePlan,
  CreatePrivilege,
  CreateRequest,
  CreateState,
  CreateTable,
  CreateUser,
} from './create/protocol.ts'
// Types only: a drop's code loads on the first drop request.
export type {
  DropChoice,
  DropDone,
  DropFacts,
  DropItem,
  DropKind,
  DropLeft,
  DropName,
  DropNote,
  DropOptions,
  DropOutcome,
  DropPlan,
  DropRequest,
  DropRows,
  DropState,
  DropWhat,
} from './drop/protocol.ts'
// Types only: an import's code loads on the first import, and what the browser shares of it is
// `@otwdesign/db-core/import`.
export type {
  ImportAcceptedLine,
  ImportBatch,
  ImportBeatLine,
  ImportDatabase,
  ImportDoneLine,
  ImportEnded,
  ImportEndRequest,
  ImportFailedLine,
  ImportFailureState,
  ImportLimits,
  ImportLine,
  ImportLostLine,
  ImportModeLine,
  ImportOptions,
  ImportRunQuery,
  ImportStarted,
  ImportStartRequest,
  ImportStatementLine,
  ImportStatus,
  ImportStoppedLine,
} from './import/protocol.ts'
// Types only: a Go's code loads on the first run of the SQL editor's Go.
export type {
  ScriptBeatLine,
  ScriptEndLine,
  ScriptError,
  ScriptLine,
  ScriptRequest,
  ScriptResult,
  ScriptStatementLine,
  ScriptStop,
  ScriptTransaction,
} from './script/protocol.ts'
