// Catalogue canonicaliser for scripts/backup-restore-rehearsal.sh (PR-2, review finding M2).
//
//   node catalogue-canonical.mjs <category>...
//       reads "category<TAB>key<TAB>definition" lines on stdin (definitions with backslash,
//       newline and tab escaped as \\, \n and \t); prints "cat.<category>=<count> <md5>" for
//       every category named (0 objects included) and, after a "--details--" line,
//       "<category>:<key> <md5>" for every object. A category not named, a repeated key or a
//       malformed line is an error.
//   node catalogue-canonical.mjs --self-test
//
// pg_dump and pg_restore of the same PostgreSQL version reproduce every index, trigger, view,
// column default and function definition byte for byte. The first measured difference is how a
// CHECK constraint's list of varchar literals is printed: created by a migration it reads
//     ANY ((ARRAY['A'::character varying, 'B'::character varying])::text[])
// and after a restore it reads
//     ANY (ARRAY[('A'::character varying)::text, ('B'::character varying)::text])
// Both build the same text[] from the same literals. canonical() rewrites exactly that shape
// (literal elements only, ANY or ALL) into the restored form.
//
// The second measured difference: a conjunction whose first operand is itself a conjunction
// (typically a range check such as "x BETWEEN 1 AND 120 AND ...") is printed nested,
//     (((x >= 1) AND (x <= 120)) AND (y IS NULL))
// and the restored server, which re-parses it, prints it flat,
//     ((x >= 1) AND (x <= 120) AND (y IS NULL))
// AND is associative, so both are the same predicate. canonical() flattens a conjunction
// into its parent only when EVERY operand of both is a complete parenthesised group, and never
// across NOT, OR, a cast, CASE or any other operator.
//
// Nothing else is changed: parentheses, white space, casts, operators, string literals and
// quoted identifiers are compared exactly as printed.
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

const ELEMENT = String.raw`'(?:[^']|'')*'::character varying`;
const LIST = new RegExp(
  String.raw`\b(ANY|ALL) \(\(ARRAY\[(${ELEMENT}(?:, ${ELEMENT})*)\]\)::text\[\]\)`,
  'g',
);
const ONE = new RegExp(ELEMENT, 'g');

// Index of the ")" matching the "(" at index start, or -1. String literals ('..', E'..') and
// quoted identifiers ("..") are skipped, so parentheses inside them are never counted.
function closing(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (c === "'" || c === '"') {
      i = endOfQuoted(text, i);
      if (i < 0) return -1;
    } else if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function endOfQuoted(text, start) {
  const quote = text[start];
  const escapes = quote === "'" && /(^|[^A-Za-z0-9_])[Ee]$/.test(text.slice(0, start));
  for (let i = start + 1; i < text.length; i += 1) {
    if (escapes && text[i] === '\\') i += 1;
    else if (text[i] === quote) {
      if (text[i + 1] === quote) i += 1;
      else return i;
    }
  }
  return -1;
}

// Split at top-level occurrences of separator (outside groups, literals and identifiers).
function splitTop(text, separator) {
  const parts = [];
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "'" || c === '"') {
      i = endOfQuoted(text, i);
      if (i < 0) return [text];
    } else if (c === '(') {
      i = closing(text, i);
      if (i < 0) return [text];
    } else if (text.startsWith(separator, i)) {
      parts.push(text.slice(from, i));
      from = i + separator.length;
      i = from - 1;
    }
  }
  parts.push(text.slice(from));
  return parts;
}

const isGroup = (part) => part.startsWith('(') && closing(part, 0) === part.length - 1;

function conjuncts(content) {
  const parts = splitTop(content, ' AND ');
  return parts.length >= 2 && parts.every(isGroup) ? parts : null;
}

function flattenGroup(content) {
  const parts = conjuncts(content);
  if (!parts) return content;
  return parts.flatMap((part) => conjuncts(part.slice(1, -1)) ?? [part]).join(' AND ');
}

function flattenAnd(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const end = endOfQuoted(text, i);
      if (end < 0) return text;
      out += text.slice(i, end + 1);
      i = end;
    } else if (c === '(') {
      const end = closing(text, i);
      if (end < 0) return text;
      out += `(${flattenGroup(flattenAnd(text.slice(i + 1, end)))})`;
      i = end;
    } else out += c;
  }
  return out;
}

// Start offsets of the string literals and quoted identifiers in text, with their ends.
function quotedRanges(text) {
  const ranges = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "'" || text[i] === '"') {
      const end = endOfQuoted(text, i);
      if (end < 0) return null;
      ranges.push([i, end]);
      i = end;
    }
  }
  return ranges;
}

// The list rewrite applies only where the list itself starts outside every literal and quoted
// identifier; a definition with an unterminated quote is left unchanged.
function rewriteLists(text) {
  const ranges = quotedRanges(text);
  if (ranges === null) return text;
  const inside = (offset) => ranges.some(([from, to]) => offset >= from && offset <= to);
  return text.replace(LIST, (match, quantifier, list, offset) =>
    inside(offset)
      ? match
      : `${quantifier} (ARRAY[${list
          .match(ONE)
          .map((element) => `(${element})::text`)
          .join(', ')}])`,
  );
}

export function canonical(definition) {
  return rewriteLists(flattenAnd(definition));
}

const md5 = (text) => createHash('md5').update(text).digest('hex');

function selfTest() {
  const failures = [];
  const differ = (a, b, why) => {
    if (canonical(a) === canonical(b)) failures.push(`collision (${why}): ${a} == ${b}`);
  };
  const same = (a, b, why) => {
    if (canonical(a) !== canonical(b)) failures.push(`not equal (${why}): ${a} != ${b}`);
  };
  // The collisions demonstrated against the earlier normalisation (review M2).
  differ('CHECK ((NOT (a AND b)))', 'CHECK (((NOT a) AND b))', 'NOT precedence');
  differ('CHECK ((((a OR b)) AND c))', 'CHECK ((a OR (b AND c)))', 'AND/OR precedence');
  differ('CHECK ((e > s))', 'CHECK (((e)::date > (s)::date))', 'casts');
  differ(
    "CHECK (((x)::text <> 'NOT SET'::text))",
    "CHECK (((x)::text <> 'NOTSET'::text))",
    'literal white space',
  );
  // The weakened interval check (review M2, end-to-end case).
  differ(
    'CHECK (((horizon_at > start_at) AND (horizon_at <= (start_at + make_interval(mins => max_session_minutes))) AND ((end_at IS NULL) OR ((end_at > start_at) AND (end_at <= horizon_at)))))',
    'CHECK ((((horizon_at > start_at) AND (horizon_at <= (start_at + make_interval(mins => max_session_minutes))) AND (end_at IS NULL)) OR ((end_at > start_at) AND (end_at <= horizon_at))))',
    'weakened interval check',
  );
  differ(
    "CHECK (((s)::text = ANY ((ARRAY['A'::character varying, 'B'::character varying])::text[])))",
    "CHECK (((s)::text = ANY ((ARRAY['A'::character varying, 'C'::character varying])::text[])))",
    'a changed list literal',
  );
  differ(
    "CHECK (((s)::text = ANY ((ARRAY['A'::character varying, 'B'::character varying])::text[])))",
    "CHECK (((s)::text = ALL ((ARRAY['A'::character varying, 'B'::character varying])::text[])))",
    'ANY versus ALL',
  );
  differ(
    "CHECK (((s)::text = ANY ((ARRAY['A'::character varying])::text[])))",
    "CHECK (((s)::text = ANY ((ARRAY['A'::character varying, 'B'::character varying])::text[])))",
    'a list with one more value',
  );
  // The one re-deparsing that a dump and restore really produces (measured on PostgreSQL 17).
  same(
    "CHECK (((provenance)::text = ANY ((ARRAY['CREATED'::character varying, 'TRANSITION'::character varying])::text[])))",
    "CHECK (((provenance)::text = ANY (ARRAY[('CREATED'::character varying)::text, ('TRANSITION'::character varying)::text])))",
    'restored varchar list',
  );
  same(
    "CHECK (((x)::text = ANY ((ARRAY['it''s'::character varying])::text[])))",
    "CHECK (((x)::text = ANY (ARRAY[('it''s'::character varying)::text])))",
    'quoted apostrophe',
  );
  same(
    "CHECK (((x)::text <> ALL ((ARRAY['A'::character varying, 'B'::character varying])::text[])))",
    "CHECK (((x)::text <> ALL (ARRAY[('A'::character varying)::text, ('B'::character varying)::text])))",
    'restored ALL list',
  );
  // The nested conjunctions a restore flattens (measured on PostgreSQL 17).
  same(
    'CHECK ((((length(btrim((name)::text)) >= 1) AND (length(btrim((name)::text)) <= 120)) AND ((name)::text = btrim((name)::text))))',
    'CHECK (((length(btrim((name)::text)) >= 1) AND (length(btrim((name)::text)) <= 120) AND ((name)::text = btrim((name)::text))))',
    'restored nested conjunction',
  );
  same(
    'CHECK ((((max_session_minutes >= 60) AND (max_session_minutes <= 1440)) AND ((long_session_minutes IS NULL) OR ((long_session_minutes >= 1) AND (long_session_minutes < max_session_minutes)))))',
    'CHECK (((max_session_minutes >= 60) AND (max_session_minutes <= 1440) AND ((long_session_minutes IS NULL) OR ((long_session_minutes >= 1) AND (long_session_minutes < max_session_minutes)))))',
    'restored nested conjunction next to a disjunction',
  );
  same(
    "CHECK ((((char_length((filename)::text) >= 1) AND (char_length((filename)::text) <= 255)) AND ((filename)::text !~ '[/\\\\[:cntrl:]]'::text)))",
    "CHECK (((char_length((filename)::text) >= 1) AND (char_length((filename)::text) <= 255) AND ((filename)::text !~ '[/\\\\[:cntrl:]]'::text)))",
    'restored nested conjunction with a regex literal',
  );
  // Flattening never crosses OR, NOT, a cast, CASE or a literal.
  differ(
    "CHECK ((name <> 'ANY ((ARRAY[''::character varying])::text[])'::citext))",
    "CHECK ((name <> 'ANY (ARRAY[(''::character varying)::text])'::citext))",
    'a list inside a string literal',
  );
  differ(
    'CHECK (("ANY ((ARRAY[\'x\'::character varying])::text[])" IS NOT NULL))',
    'CHECK (("ANY (ARRAY[(\'x\'::character varying)::text])" IS NOT NULL))',
    'a list inside a quoted identifier',
  );
  differ('CHECK ((((a) OR (b)) AND (c)))', 'CHECK (((a) OR ((b) AND (c))))', 'OR inside AND');
  differ(
    'CHECK (((NOT ((a) AND (b))) AND (c)))',
    'CHECK (((NOT (a)) AND (b) AND (c)))',
    'NOT over AND',
  );
  differ(
    'CHECK ((((a) AND (b))::boolean AND (c)))',
    'CHECK (((a) AND (b) AND (c)))',
    'cast on a conjunction',
  );
  differ('CHECK ((((a) AND (b)) AND (c)))', 'CHECK (((a) AND (b) OR (c)))', 'AND versus OR');
  differ(
    "CHECK ((((x)::text = '(a) AND (b)'::text) AND (c)))",
    "CHECK ((((x)::text = '(a)'::text) AND (b) AND (c)))",
    'AND inside a string literal',
  );
  differ(
    'CHECK (((CASE WHEN ((a) AND (b)) THEN (c) ELSE (d) END) AND (e)))',
    'CHECK (((CASE WHEN (a) THEN (c) ELSE (d) END) AND (b) AND (e)))',
    'conjunction inside CASE',
  );
  const nested = 'CHECK ((((a) AND (b)) AND (c)))';
  if (canonical(canonical(nested)) !== canonical(nested))
    failures.push('flattening is not idempotent');
  const caseExpr = 'CHECK (((CASE WHEN (a) AND (b) THEN true ELSE false END)))';
  if (canonical(caseExpr) !== caseExpr) failures.push('a CASE expression is rewritten');
  // Idempotent, and a non-literal element is never rewritten.
  const restored = "ANY (ARRAY[('A'::character varying)::text])";
  if (canonical(restored) !== restored) failures.push('the restored form is changed');
  const column = 'ANY ((ARRAY[a, b])::text[])';
  if (canonical(column) !== column) failures.push('a non-literal list is rewritten');
  for (const failure of failures) out(`FAIL ${failure}`);
  out(
    failures.length === 0
      ? 'catalogue canonicaliser self-test: all cases pass'
      : `catalogue canonicaliser self-test: ${failures.length} case(s) failed`,
  );
  process.exitCode = failures.length === 0 ? 0 : 1;
}

function out(line) {
  process.stdout.write(`${line}\n`);
}

// Report a usage (2) or input (1) error on stderr and stop.
function fail(code, message) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

async function fingerprint(expected) {
  if (expected.length === 0) {
    fail(2, 'usage: catalogue-canonical.mjs <category>... | --self-test');
  }
  const categories = new Map(expected.map((category) => [category, []]));
  const keys = new Set();
  const details = [];
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    if (line === '') continue;
    const first = line.indexOf('\t');
    const second = line.indexOf('\t', first + 1);
    if (first < 0 || second < 0) {
      fail(1, `malformed catalogue line: ${line.slice(0, 80)}`);
    }
    const category = line.slice(0, first);
    const key = line.slice(first + 1, second);
    if (!categories.has(category)) {
      fail(1, `unexpected catalogue category: ${category}`);
    }
    if (keys.has(`${category}:${key}`)) {
      fail(1, `repeated catalogue key: ${category}:${key}`);
    }
    keys.add(`${category}:${key}`);
    // Only constraints are re-deparsed by a restore (measured); every other category is
    // compared exactly as printed.
    const definition = line.slice(second + 1);
    const entry = `${key}\t${category === 'constraints' ? canonical(definition) : definition}`;
    categories.get(category).push(entry);
    details.push(`${category}:${key} ${md5(entry)}`);
  }
  if (keys.size === 0) {
    fail(1, 'no catalogue lines read');
  }
  for (const [category, entries] of categories) {
    entries.sort();
    out(`cat.${category}=${entries.length} ${entries.length ? md5(entries.join('\n')) : '-'}`);
  }
  out('--details--');
  for (const detail of details.sort()) out(detail);
}

if (process.argv[2] === '--self-test') selfTest();
else await fingerprint(process.argv.slice(2));
