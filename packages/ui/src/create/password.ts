/*
 * The User form's generated password, made in the browser and kept in the dialog's memory alone:
 * no storage, no log. Letters, digits and `-_.~`, which a URL or an .env file takes as they are;
 * one of each kind at least, which MySQL's validate_password at MEDIUM and MariaDB's
 * simple_password_check ask for.
 */

const LOWER = 'abcdefghijklmnopqrstuvwxyz'
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const DIGITS = '0123456789'
const SYMBOLS = '-_.~'
export const ALPHABET = LOWER + UPPER + DIGITS + SYMBOLS
export const PASSWORD_LENGTH = 24
/** Bytes from here up would draw the alphabet's first characters more often: they are drawn again. */
const FAIR = Math.floor(256 / ALPHABET.length) * ALPHABET.length

/** `length` random bytes. */
type Random = (length: number) => Uint8Array

const browserRandom: Random = (length) => crypto.getRandomValues(new Uint8Array(length))

/** The most characters a password may have, as the server takes it. */
const MOST = 128

/**
 * Why the server would refuse a typed password, in its words, said at the field before the
 * Review; null where it would take it. The server checks it again (mysql-sql.ts `passwordOf`),
 * whatever sent it: this only says it sooner, where it can be fixed.
 */
export function passwordProblem(password: string): string | null {
  if (!password) return 'The password can’t be empty.'
  if (/\p{Cs}/u.test(password)) return 'The password isn’t text: it holds half a character.'
  if (/\p{Cc}/u.test(password)) return 'The password can’t hold control characters.'
  if ([...password].length > MOST) return `The password is ${MOST} characters at most.`
  return null
}

/**
 * 24 characters, each drawn evenly from the alphabet (rejection sampling over random bytes), and
 * drawn again whole until it holds one of each kind: a character put where a kind was missing
 * would be less random than the rest.
 */
export function generatePassword(random: Random = browserRandom): string {
  for (;;) {
    const password = draw(random)
    if (
      [LOWER, UPPER, DIGITS, SYMBOLS].every((kind) => [...password].some((c) => kind.includes(c)))
    ) {
      return password
    }
  }
}

function draw(random: Random): string {
  let password = ''
  while (password.length < PASSWORD_LENGTH) {
    for (const byte of random(PASSWORD_LENGTH - password.length)) {
      if (byte < FAIR) password += ALPHABET[byte % ALPHABET.length]
    }
  }
  return password
}
