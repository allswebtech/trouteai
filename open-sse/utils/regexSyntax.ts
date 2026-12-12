/**
 * A reader for JavaScript regular expression source text that comes from outside (a client's
 * tool schema, an operator's masking rule).
 *
 * `readRegExpSource` walks the pattern token by token with the grammar of the JavaScript
 * engine (Annex B without the `u` flag) and writes it again from what it read: syntax from
 * fixed strings, every plain character through `escapeLiteral`. The new source means the same
 * as the old one; only plain characters such as `{` or `/` may come back escaped. It returns
 * null for a pattern the engine refuses because of its structure (an unmatched or unclosed
 * group, an unclosed class, "nothing to repeat", numbers out of order, a range out of order, a
 * bad group name or named reference). With `unicode` it reads the `\u{...}` and `\p{...}`
 * escapes and refuses a lone `{`, `}` or `]` like the engine does; the stricter rules of that
 * mode are left to the compile of the returned source.
 *
 * `isValidRegExpSyntax` answers whether `new RegExp(pattern)` would accept the pattern, without
 * compiling it.
 */

export interface ReadRegExp {
  /** The pattern written again from its tokens; same meaning as the input. */
  source: string;
  /** Distinct characters the pattern names as plain text, in order of first use (at most 32). */
  literals: string[];
  /**
   * Distinct runs of two or more plain characters that stand next to each other outside a
   * class, such as "ab" in `(ab|a)+`, in order of first use (at most 8).
   */
  sequences: string[];
}

const MAX_LITERALS = 32;
const MAX_SEQUENCES = 8;
const MAX_QUANTIFIER = 2147483647;
const CLASS_ESCAPES = "dDsSwW";
const ID_START = /[$_\p{ID_Start}]/u;
const ID_CONTINUE = /[$‌‍\p{ID_Continue}]/u;

/** Escapes the characters that have a meaning in a pattern, in or out of a class. */
function escapeLiteral(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isHexDigit(c: number): boolean {
  return isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isAsciiLetter(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isOctalDigit(c: number): boolean {
  return c >= 48 && c <= 55;
}

/** Writes an escape `\c` again: the escaped character itself never leaves unescaped. */
function writeEscape(ch: string): string {
  const escaped = escapeLiteral(ch);
  return escaped.length > ch.length ? escaped : "\\" + escaped;
}

/** Writes a run of digits, hex digits or flag letters (no character in it has a meaning). */
function writePlain(text: string): string {
  return escapeLiteral(text);
}

interface NameFrame {
  /** Group names of the alternative being read at this level, nested groups included. */
  current: Set<string>;
  /** Group names of the alternatives of this level read before. */
  done: Set<string>;
}

class Reader {
  private i = 0;
  private out = "";
  private readonly literals: string[] = [];
  private readonly seen = new Set<string>();
  private readonly sequences: string[] = [];
  /** The plain characters read since the last token that is not one. */
  private run = "";
  private readonly allNames = new Set<string>();
  private readonly references: string[] = [];
  private readonly hasNamedGroups: boolean;
  /** One frame per open group, the whole pattern first. */
  private readonly frames: NameFrame[] = [{ current: new Set(), done: new Set() }];

  private readonly s: string;
  private readonly unicode: boolean;

  constructor(s: string, unicode: boolean) {
    this.s = s;
    this.unicode = unicode;
    this.hasNamedGroups = unicode || hasNamedGroup(s);
  }

  read(): ReadRegExp | null {
    const open: boolean[] = []; // per open group: whether it is a lookbehind
    let canRepeat = false;
    const s = this.s;
    while (this.i < s.length) {
      const ch = s[this.i];
      const runBefore = this.run;
      if (ch === "|") {
        const frame = this.frames[this.frames.length - 1];
        for (const name of frame.current) frame.done.add(name);
        frame.current = new Set();
        this.out += "|";
        this.i++;
        canRepeat = false;
      } else if (ch === "(") {
        const lookbehind = this.readGroupStart();
        if (lookbehind === null) return null;
        open.push(lookbehind);
        this.frames.push({ current: new Set(), done: new Set() });
        canRepeat = false;
      } else if (ch === ")") {
        const lookbehind = open.pop();
        if (lookbehind === undefined) return null;
        const frame = this.frames.pop() as NameFrame;
        const parent = this.frames[this.frames.length - 1];
        for (const name of frame.done) parent.current.add(name);
        for (const name of frame.current) parent.current.add(name);
        this.out += ")";
        this.i++;
        canRepeat = !lookbehind;
      } else if (ch === "[") {
        if (!this.readClass()) return null;
        canRepeat = true;
      } else if (ch === "\\") {
        const repeatable = this.readAtomEscape();
        if (repeatable === null) return null;
        canRepeat = repeatable;
      } else if (ch === "^" || ch === "$") {
        this.out += ch === "^" ? "^" : "$";
        this.i++;
        canRepeat = false;
      } else if (ch === ".") {
        this.out += ".";
        this.i++;
        canRepeat = true;
      } else if (ch === "*" || ch === "+" || ch === "?") {
        if (!canRepeat) return null;
        this.out += ch === "*" ? "*" : ch === "+" ? "+" : "?";
        this.i++;
        this.readLazyMark();
        canRepeat = false;
      } else if (ch === "{") {
        const braced = this.readBracedQuantifier();
        if (braced === "invalid") return null;
        if (braced) {
          if (!canRepeat) return null;
          this.out += braced;
          this.readLazyMark();
          canRepeat = false;
        } else {
          if (this.unicode) return null;
          this.addLiteral("{");
          canRepeat = true;
        }
      } else if (ch === "}" || ch === "]") {
        if (this.unicode) return null;
        this.addLiteral(ch);
        canRepeat = true;
      } else {
        const width = this.unicode && isHighSurrogateAt(s, this.i) ? 2 : 1;
        this.addLiteral(s.slice(this.i, this.i + width));
        canRepeat = true;
      }
      if (this.run === runBefore) this.endRun();
    }
    this.endRun();
    if (open.length > 0) return null;
    for (const name of this.references) if (!this.allNames.has(name)) return null;
    return { source: this.out, literals: this.literals, sequences: this.sequences };
  }

  /** Notes the run of plain characters read so far as a sequence and starts a new one. */
  private endRun(): void {
    const run = this.run;
    this.run = "";
    if (run.length >= 2 && this.sequences.length < MAX_SEQUENCES && !this.sequences.includes(run)) {
      this.sequences.push(run);
    }
  }

  /** Writes a plain character escaped and moves past it. */
  private addLiteral(text: string): void {
    this.out += escapeLiteral(text);
    this.i += text.length;
    this.noteLiteral(text);
    this.run += text;
  }

  private noteLiteral(text: string): void {
    if (this.literals.length < MAX_LITERALS && !this.seen.has(text)) {
      this.seen.add(text);
      this.literals.push(text);
    }
  }

  private readLazyMark(): void {
    if (this.s[this.i] === "?") {
      this.out += "?";
      this.i++;
    }
  }

  /**
   * At "{": the quantifier written again when "{n}", "{n,}" or "{n,m}" follows, "invalid" for
   * numbers out of order, null when the brace is a plain character.
   */
  private readBracedQuantifier(): string | "invalid" | null {
    const s = this.s;
    let j = this.i + 1;
    const minStart = j;
    while (j < s.length && isDigit(s.charCodeAt(j))) j++;
    if (j === minStart) return null;
    const min = s.slice(minStart, j);
    let max: string | null = min;
    let open = false;
    if (s[j] === ",") {
      j++;
      const maxStart = j;
      while (j < s.length && isDigit(s.charCodeAt(j))) j++;
      if (j === maxStart) {
        max = null;
        open = true;
      } else {
        max = s.slice(maxStart, j);
      }
    }
    if (s[j] !== "}") return null;
    if (max !== null && clampCount(min) > clampCount(max)) return "invalid";
    this.i = j + 1;
    if (open) return "{" + writePlain(min) + ",}";
    if (s[minStart + min.length] === ",")
      return "{" + writePlain(min) + "," + writePlain(max ?? "") + "}";
    return "{" + writePlain(min) + "}";
  }

  /** At "(": reads the group opener; whether it is a lookbehind, null when it is invalid. */
  private readGroupStart(): boolean | null {
    const s = this.s;
    if (s[this.i + 1] !== "?") {
      this.out += "(";
      this.i++;
      return false;
    }
    const kind = s[this.i + 2];
    if (kind === ":" || kind === "=" || kind === "!") {
      this.out += kind === ":" ? "(?:" : kind === "=" ? "(?=" : "(?!";
      this.i += 3;
      return false;
    }
    if (kind === "<") {
      const next = s[this.i + 3];
      if (next === "=" || next === "!") {
        this.out += next === "=" ? "(?<=" : "(?<!";
        this.i += 4;
        return true;
      }
      this.i += 3;
      const name = this.readGroupName();
      if (name === null) return null;
      if (!this.declareName(name)) return null;
      this.out += "(?<" + writeName(name) + ">";
      return false;
    }
    // Modifiers: (?ims:...), (?ims-ims:...), (?-ims:...)
    let j = this.i + 2;
    const used = new Set<string>();
    let dash = false;
    let flags = "";
    while (j < s.length && s[j] !== ":") {
      const f = s[j];
      if (f === "-") {
        if (dash) return null;
        dash = true;
        flags += "-";
      } else if (f === "i" || f === "m" || f === "s") {
        if (used.has(f)) return null;
        used.add(f);
        flags += f === "i" ? "i" : f === "m" ? "m" : "s";
      } else {
        return null;
      }
      j++;
    }
    if (j >= s.length || used.size === 0) return null;
    this.out += "(?" + flags + ":";
    this.i = j + 1;
    return false;
  }

  /** Reads "name>" of a group or a named reference; null when it is no valid name. */
  private readGroupName(): string | null {
    const s = this.s;
    let name = "";
    for (;;) {
      if (this.i >= s.length) return null;
      if (s[this.i] === ">") {
        this.i++;
        return name.length > 0 ? name : null;
      }
      let cp: number;
      if (s[this.i] === "\\") {
        const escaped = readUnicodeEscape(s, this.i + 1, true);
        if (!escaped) return null;
        cp = escaped.cp;
        this.i = escaped.end;
      } else {
        cp = s.codePointAt(this.i) ?? 0;
        this.i += cp > 0xffff ? 2 : 1;
      }
      const ch = String.fromCodePoint(cp);
      if (!(name.length === 0 ? ID_START : ID_CONTINUE).test(ch)) return null;
      name += ch;
    }
  }

  private declareName(name: string): boolean {
    // A name may come back only in another alternative: no open alternative may hold it yet.
    for (const frame of this.frames) if (frame.current.has(name)) return false;
    this.frames[this.frames.length - 1].current.add(name);
    this.allNames.add(name);
    return true;
  }

  /** At "\\" outside a class: true or false for whether a quantifier may follow, null if invalid. */
  private readAtomEscape(): boolean | null {
    const s = this.s;
    if (this.i + 1 >= s.length) return null;
    const ch = s[this.i + 1];
    const c = s.charCodeAt(this.i + 1);
    if (ch === "b" || ch === "B") {
      this.out += ch === "b" ? "\\b" : "\\B";
      this.i += 2;
      return false;
    }
    if (ch === "k" && this.hasNamedGroups) {
      if (s[this.i + 2] !== "<") return null;
      this.i += 3;
      const name = this.readGroupName();
      if (name === null) return null;
      this.references.push(name);
      this.out += "\\k<" + writeName(name) + ">";
      return true;
    }
    if (isDigit(c) && c !== 48) {
      let j = this.i + 1;
      while (j < s.length && isDigit(s.charCodeAt(j))) j++;
      this.out += "\\" + writePlain(s.slice(this.i + 1, j));
      this.i = j;
      return true;
    }
    const atom = this.readEscapeBody(false);
    if (atom === null) return null;
    return true;
  }

  /**
   * Reads an escape shared by atoms and classes (after the "\\" at this.i). Returns the
   * character's code for a single character, -1 for a class escape such as \d, null if invalid.
   */
  private readEscapeBody(inClass: boolean): number | null {
    const s = this.s;
    if (this.i + 1 >= s.length) return null;
    const ch = s[this.i + 1];
    const c = s.charCodeAt(this.i + 1);
    if (CLASS_ESCAPES.includes(ch)) {
      this.out += "\\" + writePlain(ch);
      this.i += 2;
      return -1;
    }
    if (inClass && ch === "b") {
      this.out += "\\b";
      this.i += 2;
      return 8;
    }
    if (inClass && ch === "-") {
      this.out += "\\-";
      this.i += 2;
      return 45;
    }
    if (ch === "c") {
      const next = s.charCodeAt(this.i + 2);
      if (isAsciiLetter(next) || (inClass && !this.unicode && (isDigit(next) || next === 95))) {
        this.out += "\\c" + writePlain(s[this.i + 2]);
        this.i += 3;
        return next % 32;
      }
      // Annex B: a lone backslash; the "c" is read as the next character.
      this.out += "\\";
      this.i += 1;
      return 92;
    }
    if (ch === "x") {
      if (isHexDigit(s.charCodeAt(this.i + 2)) && isHexDigit(s.charCodeAt(this.i + 3))) {
        const hex = s.slice(this.i + 2, this.i + 4);
        this.out += "\\x" + writePlain(hex);
        this.i += 4;
        return parseInt(hex, 16);
      }
      this.out += "\\x";
      this.i += 2;
      return 120;
    }
    if (ch === "u") {
      const escaped = readUnicodeEscape(s, this.i + 1, this.unicode);
      if (escaped) {
        const at = this.i + 2;
        if (escaped.braces) {
          this.out += "\\u{" + writePlain(s.slice(at + 1, escaped.end - 1)) + "}";
        } else if (escaped.end - at === 10) {
          this.out +=
            "\\u" + writePlain(s.slice(at, at + 4)) + "\\u" + writePlain(s.slice(at + 6, at + 10));
        } else {
          this.out += "\\u" + writePlain(s.slice(at, at + 4));
        }
        this.i = escaped.end;
        return escaped.cp;
      }
      this.out += "\\u";
      this.i += 2;
      return 117;
    }
    if (this.unicode && (ch === "p" || ch === "P") && s[this.i + 2] === "{") {
      const close = s.indexOf("}", this.i + 3);
      if (close === -1) return null;
      const name = s.slice(this.i + 3, close);
      for (let k = 0; k < name.length; k++) {
        const n = name.charCodeAt(k);
        if (!(isAsciiLetter(n) || isDigit(n) || n === 95 || n === 61)) return null;
      }
      this.out += (ch === "p" ? "\\p{" : "\\P{") + writePlain(name) + "}";
      this.i = close + 1;
      return -1;
    }
    if (inClass && !this.unicode && isOctalDigit(c)) {
      let j = this.i + 1;
      let value = c - 48;
      const maxDigits = c <= 51 ? 3 : 2;
      j++;
      while (j < s.length && j - (this.i + 1) < maxDigits && isOctalDigit(s.charCodeAt(j))) {
        value = value * 8 + (s.charCodeAt(j) - 48);
        j++;
      }
      this.out += "\\" + writePlain(s.slice(this.i + 1, j));
      this.i = j;
      return value;
    }
    if (ch === "k" && inClass && this.hasNamedGroups && !this.unicode) return null;
    // Identity escape (or \0, \f, \n, \r, \t, \v): written as it was.
    const width = this.unicode && isHighSurrogateAt(s, this.i + 1) ? 2 : 1;
    const body = s.slice(this.i + 1, this.i + 1 + width);
    this.out += writeEscape(body);
    this.i += 1 + width;
    return controlValue(ch) ?? body.codePointAt(0) ?? c;
  }

  /** At "[": reads the class to its "]"; false when it is not closed or a range is out of order. */
  private readClass(): boolean {
    const s = this.s;
    this.out += "[";
    this.i++;
    if (s[this.i] === "^") {
      this.out += "^";
      this.i++;
    }
    for (;;) {
      if (this.i >= s.length) return false;
      if (s[this.i] === "]") {
        this.out += "]";
        this.i++;
        return true;
      }
      const from = this.readClassAtom();
      if (from === null) return false;
      if (s[this.i] === "-" && this.i + 1 < s.length && s[this.i + 1] !== "]") {
        this.out += "-";
        this.i++;
        const to = this.readClassAtom();
        if (to === null) return false;
        if (from !== -1 && to !== -1 && from > to) return false;
        if (this.unicode && (from === -1 || to === -1)) return false;
      }
    }
  }

  /** One class character: its code, -1 for a class escape, null if invalid. */
  private readClassAtom(): number | null {
    const s = this.s;
    if (s[this.i] === "\\") {
      if (this.i + 1 >= s.length) return null;
      const c = s.charCodeAt(this.i + 1);
      if (isDigit(c) && !isOctalDigit(c) && !this.unicode) {
        // \8 and \9 are the digits themselves
        this.out += "\\" + writePlain(s[this.i + 1]);
        this.i += 2;
        return c;
      }
      return this.readEscapeBody(true);
    }
    if (s[this.i] === "-") {
      this.out += "-";
      this.i++;
      return 45;
    }
    const width = this.unicode && isHighSurrogateAt(s, this.i) ? 2 : 1;
    const text = s.slice(this.i, this.i + width);
    this.out += escapeLiteral(text);
    this.i += width;
    this.noteLiteral(text);
    return text.codePointAt(0) ?? 0;
  }
}

function controlValue(ch: string): number | null {
  switch (ch) {
    case "f":
      return 12;
    case "n":
      return 10;
    case "r":
      return 13;
    case "t":
      return 9;
    case "v":
      return 11;
    case "0":
      return 0;
    default:
      return null;
  }
}

function clampCount(digits: string): number {
  let value = 0;
  for (let k = 0; k < digits.length; k++) {
    value = value * 10 + (digits.charCodeAt(k) - 48);
    if (value > MAX_QUANTIFIER) return MAX_QUANTIFIER;
  }
  return value;
}

function isHighSurrogateAt(s: string, at: number): boolean {
  const c = s.charCodeAt(at);
  const d = s.charCodeAt(at + 1);
  return c >= 0xd800 && c <= 0xdbff && d >= 0xdc00 && d <= 0xdfff;
}

/** Writes a group name: identifier characters, of which only "$" has a meaning in a pattern. */
function writeName(name: string): string {
  let out = "";
  for (const ch of name) out += ch === "$" ? "$" : escapeLiteral(ch);
  return out;
}

/**
 * At the "u" of "\\u": "\\uXXXX" or, in `unicode` mode (also in group names), "\\u{X...}" and a
 * surrogate pair "\\uXXXX\\uXXXX" as one code point. Null when no such escape follows.
 */
function readUnicodeEscape(
  s: string,
  at: number,
  unicode: boolean
): { cp: number; end: number; braces: boolean } | null {
  if (s[at] !== "u") return null;
  if (unicode && s[at + 1] === "{") {
    let j = at + 2;
    let cp = 0;
    while (j < s.length && isHexDigit(s.charCodeAt(j))) {
      cp = cp * 16 + parseInt(s[j], 16);
      if (cp > 0x10ffff) return null;
      j++;
    }
    if (j === at + 2 || s[j] !== "}") return null;
    return { cp, end: j + 1, braces: true };
  }
  const hex4 = (k: number) => {
    for (let m = 0; m < 4; m++) if (!isHexDigit(s.charCodeAt(k + m))) return -1;
    return parseInt(s.slice(k, k + 4), 16);
  };
  const first = hex4(at + 1);
  if (first < 0) return null;
  if (unicode && first >= 0xd800 && first <= 0xdbff && s[at + 5] === "\\" && s[at + 6] === "u") {
    const second = hex4(at + 7);
    if (second >= 0xdc00 && second <= 0xdfff) {
      return {
        cp: (first - 0xd800) * 0x400 + (second - 0xdc00) + 0x10000,
        end: at + 11,
        braces: false,
      };
    }
  }
  return { cp: first, end: at + 5, braces: false };
}

/** Whether the pattern has a named group "(?<name>" outside a class, like the engine's prescan. */
function hasNamedGroup(s: string): boolean {
  let inClass = false;
  for (let k = 0; k < s.length; k++) {
    const ch = s[k];
    if (ch === "\\") {
      k++;
    } else if (inClass) {
      if (ch === "]") inClass = false;
    } else if (ch === "[") {
      inClass = true;
    } else if (ch === "(" && s[k + 1] === "?" && s[k + 2] === "<") {
      const next = s[k + 3];
      if (next !== "=" && next !== "!") return true;
    }
  }
  return false;
}

/** Reads `pattern` and writes it again (see the file comment); null when it is invalid. */
export function readRegExpSource(pattern: string, unicode = false): ReadRegExp | null {
  if (typeof pattern !== "string") return null;
  return new Reader(pattern, unicode).read();
}

/** Whether `new RegExp(pattern)` accepts the pattern, found without compiling it. */
export function isValidRegExpSyntax(pattern: string): boolean {
  return readRegExpSource(pattern, false) !== null;
}
