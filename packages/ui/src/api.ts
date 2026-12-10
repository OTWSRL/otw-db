import type {
  Access,
  ApplyResult,
  BackupHeader,
  BackupOptions,
  Capabilities,
  Change,
  ConnectionTag,
  CreateDone,
  CreateOptions,
  CreatePlan,
  CreateRequest,
  DatabaseList,
  DriverKind,
  DropDone,
  DropFacts,
  DropOptions,
  DropPlan,
  DropRequest,
  ExportFormat,
  Filter,
  QueryResult,
  RestorePlan,
  RestoreResult,
  ResultSet,
  ScriptEndLine,
  ScriptLine,
  ScriptResult,
  ScriptStop,
  ScriptTransaction,
  ServerInfo,
  TableDetail,
  TableSummary,
  UiConfig,
} from '@otwdesign/db-core'
import type {
  ImportEnded,
  ImportLine,
  ImportOptions,
  ImportRunQuery,
  ImportStarted,
  ImportStartRequest,
  ImportStatus,
} from '@otwdesign/db-core/import'

export type {
  ApplyResult,
  BackupHeader,
  BackupOptions,
  RestorePlan,
  RestoreResult,
  Change,
  DatabaseList,
  ExportFormat,
  Filter,
  QueryResult,
  ResultSet,
  ScriptEndLine,
  ScriptLine,
  ScriptResult,
  ScriptStop,
  ScriptTransaction,
  ServerInfo,
  TableDetail,
  TableSummary,
}

/** A connection as the API lists it: never its URL. */
export interface Connection {
  name: string
  label: string
  tag: ConnectionTag | null
  /** Shown wherever people run SQL on it. */
  warning: string | null
  kind: DriverKind
  access: Access
  /** Null when this server has no driver for its kind yet. */
  capabilities: Capabilities | null
  /** The rows a statement's result keeps at most (`limits.maxRows`); absent from older servers. */
  maxRows?: number
}

/** What the API answered instead of a result. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** For a statement the database refused. */
    readonly sqlState?: string,
    /** Where in the statement, counting characters from 1. */
    readonly position?: number,
    readonly detail?: string,
    readonly hint?: string,
    /** False when something in front of the API answered in its place: a proxy, the host. */
    readonly ours = true,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/** A refusal as the API writes it. */
interface Refusal {
  code: string
  message: string
  sqlState?: string
  position?: number
  detail?: string
  hint?: string
}

/** A line the restore sends as it goes. */
export type RestoreLine =
  | { type: 'progress'; statements: number; bytes: number }
  | ({ type: 'done'; durationMs: number } & RestoreResult)
  | { type: 'error'; error: { code: string; message: string } }

/** The page's settings, which the server put in `<meta name="otw-db">`. */
export function readConfig(doc: Document = document): UiConfig {
  const content = doc.querySelector('meta[name="otw-db"]')?.getAttribute('content')
  // `vite dev` serves the page as it is, placeholder and all.
  if (!content || content.startsWith('%')) return { api: '/api' }
  return JSON.parse(content) as UiConfig
}

export interface RowsQuery {
  connection: string
  schema: string
  table: string
  limit: number
  offset: number
  order?: { column: string; descending?: boolean }[]
  filters?: Filter[]
}

/**
 * The API, with the header every call needs and its errors as ApiError. With `database`, every
 * call that reads or runs something does so on that database of the connection's server.
 */
export function createApi(config: UiConfig, onUnauthorized: () => void, database?: string) {
  const q = (params: Record<string, string>) => new URLSearchParams(params).toString()

  /** `path` and `body` naming the database, when there is one. */
  function at(path: string, body?: unknown): [string, unknown] {
    if (!database) return [path, body]
    if (body !== undefined) return [path, { ...(body as object), database }]
    return [`${path}${path.includes('?') ? '&' : '?'}${q({ database })}`, body]
  }

  function send(path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    return fetch(`${config.api}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-db-admin': '1',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      signal,
    })
  }

  async function call<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await send(path, body, signal)
    if (!response.ok) throw await failure(response)
    return (await response.json()) as T
  }

  async function failure(response: Response): Promise<ApiError> {
    const e = refusalIn(await response.json().catch(() => null))
    if (response.status === 401) onUnauthorized()
    return new ApiError(
      response.status,
      e?.code ?? 'failed',
      e?.message ?? `The server answered ${response.status}.`,
      e?.sqlState,
      e?.position,
      e?.detail,
      e?.hint,
      e !== undefined,
    )
  }
  /** A call on the database this API is for. */
  function on<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const [where, sent] = at(path, body)
    return call<T>(where, sent, signal)
  }

  const api = {
    /** The same API on another of the connection's server's databases; null for its own. */
    forDatabase: (name: string | null) => createApi(config, onUnauthorized, name ?? undefined),
    connections: () =>
      call<{ connections: Connection[] }>('/connections').then((r) => r.connections),
    /** The server's databases the connection's login may open, from the connection's own. */
    databases: (connection: string) => call<DatabaseList>(`/databases?${q({ connection })}`),
    info: (connection: string) =>
      on<{ info: ServerInfo }>(`/info?${q({ connection })}`).then((r) => r.info),
    tables: (connection: string) =>
      on<{ tables: TableSummary[] }>(`/tables?${q({ connection })}`).then((r) => r.tables),
    /**
     * The tables; where the server lists them (MySQL) its schemas, empty ones too; and where it
     * has one (MySQL), the sql_mode a session starts with, which the editor's statements are cut by.
     */
    catalog: (connection: string) =>
      on<{ tables: TableSummary[]; schemas?: string[]; sqlMode?: string }>(
        `/tables?${q({ connection })}`,
      ),
    table: (connection: string, schema: string, name: string) =>
      on<{ table: TableDetail }>(`/table?${q({ connection, schema, name })}`).then((r) => r.table),
    rows: (request: RowsQuery, signal?: AbortSignal) => on<ResultSet>('/rows', request, signal),
    count: (request: Omit<RowsQuery, 'limit' | 'offset' | 'order'>, signal?: AbortSignal) =>
      on<{ count: number }>('/count', request, signal).then((r) => r.count),
    /**
     * One statement, on a session of its own. `run` is the Go it is one of, where the editor runs
     * a Go a statement at a time: the audit logs it with each.
     */
    query: (
      connection: string,
      sql: string,
      queryId: string,
      { signal, run }: { signal?: AbortSignal; run?: string } = {},
    ) => on<QueryResult>('/query', { connection, sql, queryId, ...(run ? { run } : {}) }, signal),
    apply: (request: {
      connection: string
      schema: string
      table: string
      changes: Change[]
      dryRun?: boolean
    }) => on<ApplyResult>('/apply', request),
    /** A table (filtered and in order) as a file, with the name the server gave it. */
    exportTable: async (
      request: Omit<RowsQuery, 'limit' | 'offset'> & { format: ExportFormat },
    ): Promise<{ blob: Blob; filename: string }> => {
      const response = await send(...at('/export', request))
      if (!response.ok) throw await failure(response)
      const disposition = response.headers.get('content-disposition') ?? ''
      const filename =
        /filename="([^"]+)"/.exec(disposition)?.[1] ?? `${request.table}.${request.format}`
      return { blob: await response.blob(), filename }
    },
    /**
     * A Go: every statement, run in order on one session of their own (a write viewer's, on
     * MySQL, MariaDB and PostgreSQL). `onLine` hears each line as it comes; the last, which says
     * how the run ended, is what it resolves with. Cancel takes `scriptId` as a query's id.
     * `signal` lets go of the run: the server stops it then, as when the browser leaves.
     */
    script: async (
      connection: string,
      statements: string[],
      scriptId: string,
      onLine: (line: ScriptLine) => void,
      signal?: AbortSignal,
    ): Promise<ScriptEndLine> => {
      // The connection and database in the address: the server takes a place for the run
      // before it reads the statements.
      const where = q({ connection, ...(database ? { database } : {}) })
      const response = await send(`/script?${where}`, { statements, scriptId }, signal)
      if (!response.ok) throw await failure(response)
      let last: ScriptEndLine | null = null
      for await (const line of ndjson(response)) {
        const read = line as ScriptLine
        if (read.type === 'end') last = read
        onLine(read)
      }
      if (!last) {
        throw new ApiError(
          0,
          'failed',
          'The run stopped without saying how it ended: the connection to the server was lost.',
        )
      }
      return last
    },
    cancel: (queryId: string) =>
      call<{ canceled: boolean }>('/cancel', { queryId }).then((r) => r.canceled),
    /** What a backup of the database would hold, and whether it can be restored here. */
    backupOptions: (connection: string) =>
      on<BackupOptions>(`/backup-options?${q({ connection })}`),
    /** The backup as a file, with the name the server gave it. */
    backup: async (request: {
      connection: string
      schemas: string[]
      format: 'sql' | 'pg_dump'
    }): Promise<{ blob: Blob; filename: string }> => {
      const response = await send(...at('/backup', request))
      if (!response.ok) throw await failure(response)
      const disposition = response.headers.get('content-disposition') ?? ''
      const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? 'backup'
      return { blob: await response.blob(), filename }
    },
    restorePlan: (connection: string, header: BackupHeader) =>
      on<RestorePlan>('/restore-plan', { connection, header }),
    /**
     * Uploads `file` a piece at a time (a host may take 4.5 MB a request at most), then runs the
     * restore, telling `onLine` how it goes. Resolves with the restore's last line. `confirm` is
     * the database's name as the person typed it: the server runs nothing without it.
     */
    restore: async (
      connection: string,
      file: Blob & { name?: string },
      kind: 'sql' | 'pg_dump',
      confirm: string,
      onUpload: (sent: number) => void,
      onLine: (line: RestoreLine) => void,
    ): Promise<RestoreLine> =>
      api.restoreRun(
        connection,
        await api.restoreUpload(connection, file, kind, onUpload),
        confirm,
        onLine,
      ),
    /** Sends `file` to wait in the database, a piece at a time, and resolves with its upload. */
    restoreUpload: async (
      connection: string,
      file: Blob & { name?: string },
      kind: 'sql' | 'pg_dump',
      onUpload: (sent: number) => void,
    ): Promise<string> => {
      const { upload, chunkBytes } = await on<{ upload: string; chunkBytes: number }>(
        '/restore-start',
        { connection, size: file.size, kind, name: file.name ?? 'backup' },
      )
      try {
        for (let seq = 0, sent = 0; sent < file.size; seq += 1) {
          const piece = file.slice(sent, sent + chunkBytes)
          const [path] = at(`/restore-chunk?${q({ connection, upload, seq: String(seq) })}`)
          await retried(async () => {
            const response = await fetch(`${config.api}${path}`, {
              method: 'POST',
              headers: { 'x-db-admin': '1', 'content-type': 'application/octet-stream' },
              body: piece,
              credentials: 'same-origin',
            })
            if (!response.ok) throw await failure(response)
          })
          sent += piece.size
          onUpload(sent)
        }
      } catch (error) {
        await on('/restore-discard', { connection, upload }).catch(() => {})
        throw error
      }
      return upload
    },
    /**
     * Runs the restore of an upload, telling `onLine` how it goes, and resolves with its last
     * line. After an error whose code is `busy` the upload is still there, to run again.
     */
    restoreRun: async (
      connection: string,
      upload: string,
      confirm: string,
      onLine: (line: RestoreLine) => void,
    ): Promise<RestoreLine> => {
      const response = await send(...at('/restore-run', { connection, upload, confirm }))
      if (!response.ok) throw await failure(response)
      let last: RestoreLine | null = null
      for await (const line of ndjson(response)) {
        last = line as RestoreLine
        onLine(last)
      }
      if (!last)
        throw new ApiError(500, 'failed', 'The restore stopped without saying how it went.')
      return last
    },
    /** Drops an upload that won't be restored after all. */
    restoreDiscard: (connection: string, upload: string) =>
      on<{ discarded: true }>('/restore-discard', { connection, upload }),
    /**
     * What the Import SQL dialog shows first. An import names its own database, so none of
     * its calls take this API's.
     */
    importOptions: (connection: string) =>
      call<ImportOptions>(`/import-options?${q({ connection })}`),
    /**
     * Opens an import: the server holds a connection for it from here to importEnd. A request
     * cut by `signal` may have opened one all the same, which nothing here can then name.
     */
    importStart: (request: ImportStartRequest, signal?: AbortSignal) =>
      call<ImportStarted>('/import-start', request, signal),
    /**
     * Sends one batch of an import's statements, as `encodeFrames` wrote it (null for a batch
     * that only leaves a statement out), and gives the answer's lines as they arrive.
     *
     * Never sent again from here, whatever went wrong: a batch whose answer was lost may be
     * running all the same. Whoever calls asks importStatus where the import is.
     */
    importRun: async function* (
      query: ImportRunQuery,
      body: Uint8Array<ArrayBuffer> | null,
      signal?: AbortSignal,
    ): AsyncGenerator<ImportLine, void, void> {
      const response = await fetch(`${config.api}/import-run?${q(runParameters(query))}`, {
        method: 'POST',
        headers: {
          'x-db-admin': '1',
          ...(body ? { 'content-type': 'application/octet-stream' } : {}),
        },
        body,
        credentials: 'same-origin',
        signal,
      })
      if (!response.ok) throw await failure(response)
      for await (const line of ndjson(response, IMPORT_LINE_CHARS)) yield line as ImportLine
    },
    /** Where an import is, from the server's memory: asking runs nothing on the database. */
    importStatus: (connection: string, id: string, signal?: AbortSignal) =>
      call<ImportStatus>(`/import-status?${q({ connection, import: id })}`, undefined, signal),
    /** Ends an import: what runs is stopped, what is open is rolled back. */
    importEnd: (connection: string, id: string, signal?: AbortSignal) =>
      call<ImportEnded>('/import-end', { connection, import: id }, signal),
    /**
     * Ends the viewer's import that is open on the connection, as importEnd does, for a window
     * that hasn't its id: the server finds it by who asks. With none open it is refused as an
     * import nobody knows (404 `unknown-import`).
     */
    importEndOpen: (connection: string, signal?: AbortSignal) =>
      call<ImportEnded>('/import-end', { connection, current: true }, signal),
    /**
     * What the New dialog may offer, from the login's grants; with `lists`, what its forms offer
     * to choose from too. A create names what it makes, so none of its calls take this API's
     * database.
     */
    createOptions: (connection: string, lists = false) =>
      call<CreateOptions>(`/create-options?${q({ connection, ...(lists ? { lists: '1' } : {}) })}`),
    /** A dry run's statements and plan; or, with the plan, their run and each one's outcome. */
    createPlan: (request: CreateRequest & { dryRun: true }) => call<CreatePlan>('/create', request),
    createRun: (request: CreateRequest & { plan: string }) => call<CreateDone>('/create', request),
    /**
     * What the sidebar's menus offer in one of the server's databases (MySQL's schemas), from the
     * login's grants. A drop names its database, so none of its calls take this API's database.
     */
    dropOptions: (connection: string, database: string) =>
      call<DropOptions>(`/drop-options?${q({ connection, database })}`),
    /** What the Drop dialog shows of a table or view, or of the database where no name is given. */
    dropFacts: (connection: string, database: string, name?: string) =>
      call<DropFacts>(
        `/drop-options?${q({ connection, database, ...(name === undefined ? {} : { name }), facts: '1' })}`,
      ),
    /** A dry run's statement and plan; or, with the plan and the name typed, its run and outcome. */
    dropPlan: (request: DropRequest & { dryRun: true }) => call<DropPlan>('/drop', request),
    dropRun: (request: DropRequest & { plan: string; confirm: string }) =>
      call<DropDone>('/drop', request),
  }
  return api
}

/**
 * The refusal in what was answered, when the API wrote it: a code and a message, both text. A
 * proxy can answer in the API's place, in JSON too, and nothing of that is taken as the API's.
 */
function refusalIn(answer: unknown): Refusal | undefined {
  const error = (answer as { error?: unknown } | null)?.error
  if (typeof error !== 'object' || error === null) return undefined
  const { code, message } = error as Partial<Refusal>
  return typeof code === 'string' && typeof message === 'string' ? (error as Refusal) : undefined
}

/** Tries `work` again, twice, after a network failure or a server error: an upload goes on. */
async function retried(work: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work()
    } catch (error) {
      const again = !(error instanceof ApiError) || error.status >= 500
      if (!again || attempt === 3) throw error
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt))
    }
  }
}

/**
 * A line of import-run's answer at most, in characters. The longest holds one error message of
 * the database's; what goes on longer without a line's end isn't the API's answer.
 */
const IMPORT_LINE_CHARS = 65_536

/** A batch's place in the file and how it was split, as import-run takes them in its URL. */
function runParameters(query: ImportRunQuery): Record<string, string> {
  const { connection, start, count, nbe, aq, skip } = query
  return {
    connection,
    import: query.import,
    start: String(start),
    count: String(count),
    nbe: String(nbe),
    aq: String(aq),
    ...(skip === undefined ? {} : { skip: String(skip) }),
  }
}

/**
 * A response's lines of JSON, each as it arrives. It throws for a line that isn't JSON, and
 * with `mostChars`, for one longer than that, wherever it ends: no more of a line than that is
 * ever kept or parsed. What has arrived and not been looked at yet is one piece of the answer.
 */
export async function* ndjson(response: Response, mostChars = Infinity): AsyncGenerator<unknown> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  /** The start of a line whose end hasn't come. */
  let kept = ''
  /** `kept` with `piece` from `from` to `to` after it, unless that is too long a line. */
  const withMore = (piece: string, from: number, to: number): string => {
    if (kept.length + to - from > mostChars) {
      throw new Error(
        `A line of the answer is longer than ${mostChars.toLocaleString('en')} characters.`,
      )
    }
    return kept + piece.slice(from, to)
  }
  for (;;) {
    const { done, value: piece = '' } = await reader.read()
    let from = 0
    for (let end = piece.indexOf('\n'); end !== -1; end = piece.indexOf('\n', from)) {
      const line = withMore(piece, from, end).trim()
      kept = ''
      from = end + 1
      if (line) yield JSON.parse(line)
    }
    kept = withMore(piece, from, piece.length)
    if (done) break
  }
  if (kept.trim()) yield JSON.parse(kept)
}

export type Api = ReturnType<typeof createApi>
