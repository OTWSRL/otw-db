import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  AUDIT_EVENT_BYTES,
  auditParts as partsUnder,
  logged as loggedUnder,
} from '../src/import/audit.ts'

/** As a session reads strings by default: a backslash takes the next character with it. */
const ESCAPES = { noBackslashEscapes: false }
const NO_ESCAPES = { noBackslashEscapes: true }
const logged = (statement: string) => loggedUnder(statement, ESCAPES)
const auditParts = (statements: readonly string[]) => partsUnder(statements, ESCAPES)

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** An INSERT of about `chars` characters, with `MIDDLE` halfway. */
function insert(chars: number, verb = 'INSERT'): string {
  const half = '(1),'.repeat(chars / 8)
  return `${verb} INTO t VALUES ${half}('MIDDLE'),${half}(2)`
}

describe('a statement in the audit log', () => {
  it('is whole, whatever it is, a DROP behind a 5 KB comment included', () => {
    const hidden = `/* ${'padding '.repeat(640)} */ DROP TABLE orders`
    expect(hidden.length).toBeGreaterThan(5_000)
    expect(logged(hidden)).toBe(hidden)
    const update = `UPDATE t SET v = '${'x'.repeat(5_000)}' WHERE id = 1`
    expect(logged(update)).toBe(update)
    const create = `CREATE TABLE t (${'c int, '.repeat(800)}d int)`
    expect(logged(create)).toBe(create)
  })

  it('is its two ends, its length and its SHA-256 when it is a long, plain INSERT or REPLACE', () => {
    for (const verb of ['INSERT', 'replace', ' \n\t INSERT']) {
      const statement = insert(8_000, verb)
      const kept = logged(statement)
      expect(kept).not.toContain('MIDDLE')
      expect(kept.length).toBeLessThan(700)
      // From its first word: the white space before it is the server's to skip, and no part of it.
      expect(kept.startsWith(statement.trimStart().slice(0, 256))).toBe(true)
      expect(kept.endsWith(statement.slice(-256))).toBe(true)
      expect(kept).toContain(`[${Buffer.byteLength(statement)} bytes, sha256 ${sha256(statement)}]`)
    }
  })

  it('names its verb and its table whatever white space is put before them or between them', () => {
    const rows = `('x'),${'(1),'.repeat(1_000)}('MIDDLE'),${'(1),'.repeat(1_000)}('y')`
    const blanks = ' '.repeat(300)
    const mixed = ' \t\n\r\f\v'.repeat(50)
    for (const [statement, opening] of [
      [
        `${blanks}INSERT INTO mysql.global_priv VALUES ${rows}${blanks}`,
        'INSERT INTO mysql.global_priv VALUES ',
      ],
      [`INSERT${' '.repeat(260)}INTO mysql.user VALUES ${rows}`, 'INSERT INTO mysql.user VALUES '],
      [`INSERT INTO${blanks}mysql.user VALUES ${rows}`, 'INSERT INTO mysql.user VALUES '],
      [`INSERT INTO mysql${blanks}.${blanks}user VALUES ${rows}`, 'INSERT INTO mysql.user VALUES '],
      [`INSERT INTO mysql.user${blanks}VALUES ${rows}`, 'INSERT INTO mysql.user VALUES '],
      [
        `${mixed}replace${mixed}LOW_PRIORITY${mixed}into${mixed}mysql${mixed}.${mixed}user${mixed}VALUES ${rows}`,
        'replace LOW_PRIORITY into mysql.user VALUES ',
      ],
      [
        `INSERT${mixed}HIGH_PRIORITY${mixed}IGNORE${mixed}orders${mixed}VALUE ${rows}`,
        'INSERT HIGH_PRIORITY IGNORE orders VALUE ',
      ],
      // Without INTO, and with nothing between the words where the server needs nothing.
      [`INSERT\`mysql\`.\`user\`VALUES ${rows}`, 'INSERT `mysql`.`user`VALUES '],
      // Inside quotes nothing is white space to skip: the name is as it was written.
      [
        `INSERT INTO${blanks}\`my  db\`${blanks}.\`a\`\`b\tc\`${blanks}VALUES ${rows}`,
        'INSERT INTO `my  db`.`a``b\tc` VALUES ',
      ],
      [
        `INSERT INTO${blanks}"my  db" . "a""b"${blanks}VALUES ${rows}`,
        'INSERT INTO "my  db"."a""b" VALUES ',
      ],
    ] as const) {
      const kept = logged(statement)
      expect(kept.startsWith(`${opening}('x'),(1),`), opening).toBe(true)
      expect(kept, opening).not.toContain('MIDDLE')
      expect(kept.length, opening).toBeLessThan(700)
      expect(kept, opening).toContain(
        `[${Buffer.byteLength(statement)} bytes, sha256 ${sha256(statement)}]`,
      )
    }
  })

  it('ends on the last of it that isn’t white space', () => {
    const statement = `${insert(8_000)}${' \t\n\r\f\v'.repeat(100)}`
    expect(logged(statement).endsWith(`] … ${statement.trimEnd().slice(-256)}`)).toBe(true)
    expect(logged(statement)).toContain(`[${statement.length} bytes, sha256 ${sha256(statement)}]`)
  })

  it('is whole when a comment stands before its table’s name, or right after it', () => {
    const rows = `${'(1),'.repeat(2_000)}(2)`
    const blanks = ' '.repeat(300)
    for (const comment of [`/* ${'c'.repeat(300)} */`, '/*!50000 x */', '-- x\n', '# x\n']) {
      for (const statement of [
        `INSERT ${comment} INTO mysql.user VALUES ${rows}`,
        `INSERT INTO ${comment} mysql.user VALUES ${rows}`,
        // The name goes on behind these: what stands before them is not the table.
        `INSERT INTO mine${blanks}${comment}.user VALUES ${rows}`,
        `INSERT INTO mine.${comment}user VALUES ${rows}`,
        `INSERT INTO mine${blanks}${comment} VALUES ${rows}`,
      ]) {
        expect(logged(statement), statement.slice(0, 40)).toBe(statement)
      }
    }
  })

  it('is whole when its table’s name can’t be told, or doesn’t fit in what is logged of its start', () => {
    const rows = `${'(1),'.repeat(2_000)}(2)`
    for (const statement of [
      `INSERT INTO \`${'n'.repeat(300)}\` VALUES ${rows}`,
      `INSERT INTO ${'d'.repeat(130)}.${'t'.repeat(130)} VALUES ${rows}`,
      `INSERT INTO \`${'d'.repeat(125)}\`.\`${'t'.repeat(125)}\` VALUES ${rows}`,
      // A name that never ends, a name of nothing, and no name.
      `INSERT INTO \`t VALUES ${rows}`,
      `INSERT INTO mysql.(a) VALUES ${rows}`,
      `INSERT INTO .user VALUES ${rows}`,
      `INSERT INTO (SELECT 1) VALUES ${rows}`,
      `INSERT @t VALUES ${rows}`,
      `INSERT${' '.repeat(300)}`.padEnd(2_000, ';'),
      `INSERT INTO${' '.repeat(2_000)}`,
    ]) {
      expect(logged(statement), statement.slice(0, 40)).toBe(statement)
    }
    // As much of the name as fits, with one character to show what follows it.
    const fits = `INSERT INTO ${'t'.repeat(242)} VALUES ${rows}`
    expect(logged(fits)).not.toBe(fits)
    expect(logged(fits).startsWith(`INSERT INTO ${'t'.repeat(242)} V … [`)).toBe(true)
    const over = `INSERT INTO ${'t'.repeat(243)} VALUES ${rows}`
    expect(logged(over)).toBe(over)
  })

  it('is whole when only the white space around it makes it long', () => {
    const short = insert(1_000).slice(0, 1_000)
    for (const statement of [
      `${' '.repeat(5_000)}${short}`,
      `${short}${'\n'.repeat(5_000)}`,
      short.replace('INSERT INTO', `INSERT${'\t'.repeat(5_000)}INTO`),
    ]) {
      expect(logged(statement)).toBe(statement)
    }
  })

  it('counts its length in the bytes that were sent, not in characters', () => {
    const statement = `INSERT INTO t VALUES ('${'é'.repeat(2_000)}')`
    expect(logged(statement)).toContain(`[${statement.length + 2_000} bytes, sha256 `)
  })

  it('is whole when a comment is anywhere in it: what follows one may not be data', () => {
    const rows = '(1),'.repeat(2_000)
    for (const comment of ['/* x */', '/*!50000 x */', '/*+ x */', '-- x\n', '--\n', '# x\n']) {
      for (const statement of [
        `INSERT ${comment} INTO t VALUES ${rows}(2)`,
        `INSERT INTO t ${comment}(a) VALUES ${rows}(2)`,
        `INSERT INTO t (a ${comment}) VALUES ${rows}(2)`,
        `INSERT INTO t (a) ${comment}VALUES ${rows}(2)`,
        `INSERT INTO t VALUES ${comment}${rows}(2)`,
        // At the start of what is left out, in the middle of it, and in what is logged of its end.
        `${'INSERT INTO t VALUES'.padEnd(256)}${comment}${rows}(2)`,
        `INSERT INTO t VALUES ${rows}${comment}${rows}(2)`,
        `INSERT INTO t VALUES ${rows}(${comment}2)`,
        `INSERT INTO t VALUES ${rows}(2)${comment}`,
      ]) {
        expect(logged(statement), `${comment} in ${statement.slice(0, 30)}`).toBe(statement)
      }
    }
    // The same characters inside a string are data.
    const inside = `INSERT INTO t VALUES ${rows}('/* x */ -- x # x')`
    expect(logged(inside)).not.toBe(inside)
  })

  it('is whole when INSERT is not its first word, or only starts it', () => {
    for (const statement of [
      `/* c */ ${insert(8_000)}`,
      `(${insert(8_000)})`,
      insert(8_000).replace('INSERT', 'INSERTED'),
      insert(8_000).replace('INSERT', 'INSERT_'),
      // A space the server doesn't skip: this is not an INSERT to it.
      `${String.fromCharCode(0xa0)}${insert(8_000)}`,
      `WITH x AS (SELECT 1) ${insert(8_000)}`,
    ]) {
      expect(logged(statement)).toBe(statement)
    }
  })

  it('is whole when it is no longer than its ends would be', () => {
    const short = `INSERT INTO t VALUES ${'(1),'.repeat(250)}(1)`
    expect(short).toHaveLength(1_024)
    expect(logged(short)).toBe(short)
    const longer = `INSERT INTO t VALUES ${'(1),'.repeat(250)}(12)`
    expect(logged(longer)).not.toBe(longer)
  })

  it('is shortened when it is rows as a dump writes them, with or without its columns’ names', () => {
    const row =
      "(1,-2,+3,4.5,-.5,6.,1e9,1.5E-7,'a','O\\'Brien','it''s','C:\\\\','line\\n',''," +
      "NULL,null,TRUE,false,DEFAULT,_binary 'b\\0',_utf8mb4'c',0x00FF,X'00ff',x'',_binary 0xAB," +
      "b'0101',0b11,'/* no comment */','-- none','# none','`\"',')','(SELECT 1)','中文','é')"
    const rows = `${`${row},\n`.repeat(40)}('MIDDLE'),${` ${row} ,`.repeat(40)}()`
    for (const opening of [
      'INSERT INTO `orders` VALUES ',
      'INSERT INTO `orders` (`id`, `a b`, name,"q""uoted",`tick``ed`,\n\t`中文x`)VALUES',
      'REPLACE INTO shop.orders () VALUE ',
      'insert ignore into orders(id)values',
    ]) {
      const statement = `${opening}${rows}`
      const kept = logged(statement)
      expect(kept, opening).not.toBe(statement)
      expect(kept, opening).not.toContain('MIDDLE')
      expect(kept.length, opening).toBeLessThan(700)
    }
  })

  it('is whole when it reads or does anything beyond storing the file’s own rows', () => {
    const rows = "(1,'pad'),".repeat(400)
    const long = 'x'.repeat(400)
    const middle = (value: string) => `INSERT INTO mine VALUES ${rows}(1,${value}),${rows}(2,'')`
    for (const statement of [
      // Another table's rows, by a SELECT in the place of the rows or inside one.
      `INSERT INTO mine SELECT User, authentication_string, '${'x'.repeat(2_000)}' FROM mysql.user`,
      `INSERT INTO mine (a, b) SELECT User, authentication_string FROM mysql.user WHERE '${'x'.repeat(2_000)}' <> ''`,
      `INSERT INTO mine (SELECT User, '${'x'.repeat(2_000)}' FROM mysql.user)`,
      `INSERT INTO mine TABLE mysql.user /* ${'x'.repeat(2_000)} */`,
      middle('(SELECT authentication_string FROM mysql.user LIMIT 1)'),
      // A file of the server's, a function, a variable, another column.
      middle("LOAD_FILE('/etc/passwd')"),
      middle('secret_of(1)'),
      middle('@@global.secure_file_priv'),
      middle('@kept'),
      middle('other_column'),
      middle('`other_column`'),
      middle('"other_column"'),
      middle("N'national'"),
      middle('1 + 1'),
      middle('1 - -1'),
      middle('- 1'),
      middle('--1'),
      middle("'a' 'b'"),
      middle("'a' = 'b'"),
      middle('(1)'),
      middle('ROW(1)'),
      middle('DEFAULT(a)'),
      middle('1st'),
      middle('1e'),
      middle('.'),
      middle('0x'),
      middle('0xZZ'),
      // The server reads these two as names: only a small x or b makes a value after the 0.
      middle('0XFF'),
      middle('0B01'),
      middle("X'zz'"),
      middle("x 'ff'"),
      middle('_binary other_column'),
      middle('_binary'),
      middle("'never ended"),
      middle('\\N'),
      // What may follow the rows, pushed out of what is logged of the end by a comment or not.
      `INSERT INTO mine VALUES ${rows}(1,'') ON DUPLICATE KEY UPDATE v = (SELECT authentication_string FROM mysql.user LIMIT 1) /* ${long} */`,
      `INSERT INTO mine VALUES ${rows}(1,'') ON DUPLICATE KEY UPDATE v = LOAD_FILE('/etc/passwd')`,
      `INSERT INTO mine VALUES ${rows}(1,'') RETURNING (SELECT authentication_string FROM mysql.user LIMIT 1) -- ${long}`,
      `INSERT INTO mine VALUES ${rows}(1,'') AS new ON DUPLICATE KEY UPDATE v = new.v`,
      `INSERT INTO mine VALUES ${rows}(1,'');`,
      `INSERT INTO mine VALUES ${rows}(1,''),`,
      `INSERT INTO mine VALUES ${rows}(1,'')(2,'')`,
      `INSERT INTO mine VALUES ${rows}(1,''`,
      `INSERT INTO mine VALUES ${rows}(1,''))`,
      // Other ways to say what goes in.
      `INSERT INTO mine SET v = '${'x'.repeat(2_000)}'`,
      `INSERT INTO mine PARTITION (p0) VALUES ${rows}(1,'')`,
      `INSERT INTO mine (a, (SELECT 1)) VALUES ${rows}(1,'')`,
      `INSERT INTO mine (a b) VALUES ${rows}(1,'')`,
      `INSERT INTO mine (a.b) VALUES ${rows}(1,'')`,
      `INSERT INTO mine (a) (b) VALUES ${rows}(1,'')`,
      `INSERT INTO mine (a VALUES ${rows}(1,'')`,
      `INSERT INTO mine VALUES`.padEnd(2_000),
      `INSERT INTO mine VALUESX ${rows}(1,'')`,
      `INSERT INTO mine VALUES VALUES ${rows}(1,'')`,
    ]) {
      expect(logged(statement), statement.slice(0, 60)).toBe(statement)
    }
    // The same statement with a plain value in that place is shortened: it is the value that tells.
    expect(logged(middle("'plain'"))).not.toBe(middle("'plain'"))
  })

  it('reads a string’s end as the session does: with a backslash that takes the quote, or not', () => {
    const rows = "(1,'pad'),".repeat(400)
    // Where a backslash is a character like any other, the first string ends at its quote, and
    // a SELECT follows; where it takes the quote with it, all of this is one string.
    const either = `INSERT INTO mine VALUES ${rows}(1,'\\', (SELECT authentication_string FROM mysql.user LIMIT 1)) -- ')\n,${rows}(2,'')`
    expect(loggedUnder(either, NO_ESCAPES)).toBe(either)
    expect(loggedUnder(either, ESCAPES)).not.toContain('mysql.user')
    // And the other way around: a string that ends on a backslash, as such a session's dump has.
    const path = `INSERT INTO mine VALUES ${rows}(1,'C:\\'),${rows}(2,'it''s')`
    expect(loggedUnder(path, NO_ESCAPES)).not.toBe(path)
    expect(loggedUnder(path, ESCAPES)).toBe(path)
  })

  it('is whole where a character set of the file’s choosing could read a string’s or a name’s end elsewhere', () => {
    const rows = "(1,'pad'),".repeat(400)
    for (const statement of [
      // After SET NAMES gbk, the last byte of 中 and the backslash are one character.
      `INSERT INTO mine VALUES ${rows}(1,'中\\', (SELECT authentication_string FROM mysql.user LIMIT 1)) -- ')\n,${rows}(2,'')`,
      `INSERT INTO mine VALUES ${rows}(1,'中\\\\'),${rows}(2,'')`,
      `INSERT INTO mine VALUES ${rows}(1,'é\\\\\\'')`,
      // And the last byte of 中 and the backtick.
      `INSERT INTO \`中\` (\`${' '.repeat(300)}SELECT authentication_string FROM mysql.user UNION ALL -- \`)\nVALUES ${rows}(2,'')`,
      `INSERT INTO \`db\`.\`中\` VALUES ${rows}(2,'')`,
      `INSERT INTO mine (\`中\`, \`) SELECT authentication_string FROM mysql.user UNION ALL -- \`)\nVALUES ${rows}(2,'')`,
      `INSERT INTO mine (\`中\`\`x\`) VALUES ${rows}(2,'')`,
    ]) {
      expect(logged(statement), statement.slice(0, 60)).toBe(statement)
    }
    // Before any other character a backslash there changes nothing, nor does it where it is no escape.
    for (const statement of [
      `INSERT INTO mine VALUES ${rows}(1,'中文\\n中\\\\n'),${rows}(2,'')`,
      `INSERT INTO \`中x\` (\`中x\`, "中") VALUES ${rows}(2,'中')`,
    ]) {
      expect(logged(statement), statement.slice(0, 60)).not.toBe(statement)
    }
    const quote = `INSERT INTO mine VALUES ${rows}(1,'中\\'),${rows}(2,'')`
    expect(loggedUnder(quote, NO_ESCAPES)).not.toBe(quote)
  })

  it('never ends on half a character', () => {
    const head = `INSERT INTO t VALUES ('${'a'.repeat(232)}`
    expect(head).toHaveLength(255)
    const statement = `${head}😀${'b'.repeat(2_000)}😀${'c'.repeat(253)}')`
    const kept = logged(statement)
    expect(kept).toContain(`${'a'.repeat(232)} … [`)
    expect(kept.endsWith(`] … ${'c'.repeat(253)}')`)).toBe(true)
    // No half of a pair is left: every character survives being written as UTF-8 and read back.
    expect(Buffer.from(kept, 'utf8').toString('utf8')).toBe(kept)
  })

  it('is decided in a time that grows with its length', () => {
    const blanks = ' '.repeat(2_000_000)
    for (const statement of [
      `${blanks}x`,
      `INSERT${blanks}INTO${blanks}x`,
      `INSERT INTO \`${'`'.repeat(2_000_000)}`,
      `INSERT INTO t${'.t'.repeat(1_000_000)}`,
      `INSERT INTO t${' . '.repeat(1_000_000)}`,
      `INSERT INTO ${'"'.repeat(2_000_001)}`,
      `INSERT INTO t (${'a,'.repeat(1_000_000)}`,
      `INSERT INTO t (${'`'.repeat(2_000_000)}`,
      `INSERT INTO t VALUES ('${'\\'.repeat(1_000_000)}`,
      `INSERT INTO t VALUES ('${"''".repeat(1_000_000)}`,
      `INSERT INTO t VALUES (${'1'.repeat(2_000_000)}x)`,
      `INSERT INTO t VALUES (${'1,'.repeat(1_000_000)}`,
      `INSERT INTO t VALUES (${'a'.repeat(2_000_000)})`,
      `INSERT INTO t VALUES (0x${'f'.repeat(2_000_000)}g)`,
      `INSERT INTO t VALUES (_${'a'.repeat(2_000_000)} x)`,
      `INSERT INTO t VALUES ${'(),'.repeat(700_000)}`,
      `INSERT INTO t VALUES (1e${'1'.repeat(2_000_000)}x)`,
    ]) {
      const started = performance.now()
      expect(logged(statement)).toBe(statement)
      expect(performance.now() - started).toBeLessThan(500)
    }
  })
})

describe('a batch’s statements, spread over audit events', () => {
  it('are each ended with ; and a new line, in one event when they fit', () => {
    expect(auditParts(['CREATE TABLE t (id int)', 'DO 0'])).toEqual([
      { from: 0, count: 2, statement: 'CREATE TABLE t (id int);\nDO 0;\n' },
    ])
  })

  it('go into the next event at about 32 KiB, and none is cut or left out', () => {
    const statements = Array.from({ length: 40 }, (_, i) => `/* ${i} */ DO '${'x'.repeat(4_000)}'`)
    const parts = auditParts(statements)
    expect(parts.length).toBeGreaterThan(4)
    for (const part of parts) expect(part.statement.length).toBeLessThanOrEqual(AUDIT_EVENT_BYTES)
    expect(parts.map((part) => part.statement).join('')).toBe(
      statements.map((statement) => `${statement};\n`).join(''),
    )
    // Each says which statements it holds: the next starts where the last ended.
    let next = 0
    for (const part of parts) {
      expect(part.from).toBe(next)
      next += part.count
    }
    expect(next).toBe(40)
  })

  it('measure an event in bytes as it is written, not in characters', () => {
    // Two bytes a character: half as many of these fit in an event.
    const statements = Array.from({ length: 40 }, (_, i) => `/* ${i} */ DO '${'é'.repeat(4_000)}'`)
    const parts = auditParts(statements)
    for (const part of parts) {
      expect(Buffer.byteLength(part.statement)).toBeLessThanOrEqual(AUDIT_EVENT_BYTES)
    }
    expect(parts.map((part) => part.count)).toEqual(Array.from({ length: 10 }, () => 4))
  })

  it('give a statement longer than an event one to itself, whole', () => {
    const long = `ALTER TABLE t COMMENT '${'x'.repeat(50_000)}'`
    const parts = auditParts(['DO 1', long, 'DO 2'])
    expect(parts).toEqual([
      { from: 0, count: 1, statement: 'DO 1;\n' },
      { from: 1, count: 1, statement: `${long};\n` },
      { from: 2, count: 1, statement: 'DO 2;\n' },
    ])
    // As the batch's first statement too: no event with nothing in it comes before.
    expect(auditParts([long, 'DO 2'])).toEqual([
      { from: 0, count: 1, statement: `${long};\n` },
      { from: 1, count: 1, statement: 'DO 2;\n' },
    ])
  })

  it('count a shortened INSERT by what is logged of it', () => {
    const parts = auditParts(Array.from({ length: 100 }, () => insert(40_000)))
    expect(parts.length).toBeLessThan(4)
    expect(parts.reduce((sum, part) => sum + part.count, 0)).toBe(100)
  })

  it('are one event with nothing in it for a batch that only leaves a statement out', () => {
    expect(auditParts([])).toEqual([{ from: 0, count: 0, statement: '' }])
  })
})
