// A minimal pull parser and the escaping function, tailored to the XML spoken by S3.
// The generated readers dispatch on an integer built from the length and the first
// character of the tag, so no string is allocated for the names of the elements.

const NEEDS_ESCAPE = /[&<>"'\r\n\u0085\u2028]/
const ESCAPE = /[&<>"'\r\n\u0085\u2028]/g
const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
  '\r': '&#x0D;',
  '\n': '&#x0A;',
  '\u0085': '&#x85;',
  '\u2028': '&#x2028;'
}

export function escapeXml (value: string): string {
  if (typeof value !== 'string') value = String(value)
  return NEEDS_ESCAPE.test(value) ? value.replace(ESCAPE, (c) => ESCAPES[c]) : value
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function unescapeXml (value: string): string {
  // The ETags, which are in every entry of the lists, are usually between two escaped quotes
  if (value.startsWith('&quot;') && value.endsWith('&quot;') && value.indexOf('&', 6) === value.length - 6) {
    return '"' + value.slice(6, -6) + '"'
  }
  return value.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(\w+));/g, (match, hex, dec, name) => {
    if (name !== undefined) return ENTITIES[name] ?? match
    const code = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10)
    return code <= 0x10ffff ? String.fromCodePoint(code) : match
  })
}

export class XmlError extends Error {
  override name = 'XmlError'
}

const LT = 60
const GT = 62
const SLASH = 47

export class XmlReader {
  /** Whether the current element is self-closing. */
  empty = false
  #s: string
  /** Current position, right after the last tag that was read. */
  #p = 0
  /** Boundaries of the name of the current element. */
  #start = 0
  #end = 0
  /** End of the current start tag, only needed for the attributes. */
  #tagEnd = 0

  constructor (s: string) {
    this.#s = s
  }

  /** Moves to the next child of the current element, or returns false after its end tag. */
  next (): boolean {
    const s = this.#s
    let p = this.#p
    for (;;) {
      if (s.charCodeAt(p) !== LT) {
        p = s.indexOf('<', p)
        if (p === -1) throw new XmlError('Unexpected end of the XML document')
      }
      let c = s.charCodeAt(++p)
      if (c === SLASH) {
        this.#p = this.#after('>', p)
        return false
      }
      if (c === 33 /* ! */) {
        if (s.startsWith('!--', p)) p = this.#after('-->', p)
        else if (s.startsWith('![CDATA[', p)) p = this.#after(']]>', p)
        else p = this.#after('>', p)
        continue
      }
      if (c === 63 /* ? */) {
        p = this.#after('?>', p)
        continue
      }
      this.#start = p
      while (c > 32 && c !== GT && c !== SLASH) c = s.charCodeAt(++p)
      this.#end = p
      if (c === GT) {
        this.empty = false
        this.#tagEnd = p
        this.#p = p + 1
      } else {
        this.#attributes(p)
      }
      return true
    }
  }

  #after (token: string, from: number): number {
    const i = this.#s.indexOf(token, from)
    if (i === -1) throw new XmlError('Unexpected end of the XML document')
    return i + token.length
  }

  #attributes (p: number): void {
    const s = this.#s
    for (; p < s.length; p++) {
      const c = s.charCodeAt(p)
      if (c === 34 || c === 39) {
        p = this.#after(s[p], p + 1) - 1
      } else if (c === GT) {
        this.empty = s.charCodeAt(p - 1) === SLASH
        this.#tagEnd = p
        this.#p = p + 1
        return
      }
    }
    throw new XmlError('Unexpected end of the XML document')
  }

  /** Identifies the name of the current element, see the top of this file. */
  tag (): number {
    return ((this.#end - this.#start) << 8) | this.#s.charCodeAt(this.#start)
  }

  is (name: string): boolean {
    return this.#s.startsWith(name, this.#start) && this.#end - this.#start === name.length
  }

  name (): string {
    return this.#s.slice(this.#start, this.#end)
  }

  attr (name: string): string | undefined {
    if (this.#tagEnd === this.#end) return undefined
    const tag = this.#s.slice(this.#end, this.#tagEnd)
    const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag)
    return m === null ? undefined : unescapeXml(m[1] ?? m[2])
  }

  /** Reads the content of the current element, up to and including its end tag. */
  text (): string {
    if (this.empty) return ''
    const s = this.#s
    const from = this.#p
    const lt = s.indexOf('<', from)
    if (lt === -1) throw new XmlError('Unexpected end of the XML document')
    if (s.charCodeAt(lt + 1) !== SLASH) return this.#slowText()
    const gt = lt + 2 + this.#end - this.#start
    this.#p = s.charCodeAt(gt) === GT ? gt + 1 : this.#after('>', lt)
    if (lt === from) return ''
    const text = s.slice(from, lt)
    return text.includes('&') ? unescapeXml(text) : text
  }

  // CDATA sections, comments and unexpected child elements
  #slowText (): string {
    const s = this.#s
    let text = ''
    for (;;) {
      const lt = s.indexOf('<', this.#p)
      if (lt === -1) throw new XmlError('Unexpected end of the XML document')
      text += unescapeXml(s.slice(this.#p, lt))
      if (s.startsWith('<![CDATA[', lt)) {
        const end = this.#after(']]>', lt)
        text += s.slice(lt + 9, end - 3)
        this.#p = end
      } else if (s.startsWith('<!--', lt)) {
        this.#p = this.#after('-->', lt)
      } else if (s.charCodeAt(lt + 1) === SLASH) {
        this.#p = this.#after('>', lt)
        return text
      } else {
        this.#p = lt
        this.next()
        this.skip()
      }
    }
  }

  num (): number | undefined {
    const text = this.text()
    return text === '' ? undefined : +text
  }

  bool (): boolean | undefined {
    const text = this.text()
    return text === '' ? undefined : text === 'true'
  }

  date (): Date | undefined {
    return parseDate(this.text())
  }

  list<T> (tag: string, read: (r: XmlReader, o: any) => T): T[] {
    const out: T[] = []
    if (this.empty) return out
    while (this.next()) {
      if (this.is(tag)) out.push(read(this, {}))
      else this.skip()
    }
    return out
  }

  /** Ignores the current element and all its children. */
  skip (): void {
    if (this.empty) return
    let depth = 1
    while (depth > 0) {
      if (!this.next()) depth--
      else if (!this.empty) depth++
    }
  }
}

const digits2 = (s: string, i: number): number => s.charCodeAt(i) * 10 + s.charCodeAt(i + 1) - 528

/** Parses both ISO 8601 and HTTP dates, with a fast path for the exact formats used by S3. */
export function parseDate (s: string): Date | undefined {
  let time = NaN
  if (s.charCodeAt(4) === 45 && s.charCodeAt(s.length - 1) === 90 && (s.length === 24 || s.length === 20)) {
    // 2026-12-16T10:20:30.000Z or 2026-12-16T10:20:30Z
    const ms = s.length === 24 ? digits2(s, 20) * 10 + s.charCodeAt(22) - 48 : 0
    time = Date.UTC(digits2(s, 0) * 100 + digits2(s, 2), digits2(s, 5) - 1, digits2(s, 8), digits2(s, 11), digits2(s, 14), digits2(s, 17), ms)
  } else {
    return parseHttpDate(s)
  }
  if (time !== time) time = Date.parse(s) // eslint-disable-line no-self-compare
  return time !== time ? undefined : new Date(time) // eslint-disable-line no-self-compare
}

const MONTHS = 'JanFebMarAprMayJunJulAugSepOctNovDec'

export function parseHttpDate (s: string): Date | undefined {
  let time = NaN
  if (s.length === 29 && s.endsWith(' GMT')) {
    // Wed, 16 Dec 2026 10:20:30 GMT
    const month = MONTHS.indexOf(s.slice(8, 11)) / 3
    time = Date.UTC(digits2(s, 12) * 100 + digits2(s, 14), month, digits2(s, 5), digits2(s, 17), digits2(s, 20), digits2(s, 23))
  } else if (s !== '') {
    time = Date.parse(s)
  }
  return time !== time ? undefined : new Date(time) // eslint-disable-line no-self-compare
}
