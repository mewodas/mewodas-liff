// Notion API と同じ形 ⇔ DB に置く小さな形 の変換と、検索・並べ替え（DB にも Notion にも触らない純関数）
//
// Notion のページ JSON は 1件 約6KB あり、そのまま持つと Neon の無料枠（通信 5GB/月）を圧迫する。
// 値だけを持ち、読み出す時に列の定義（nx_databases.props）から元の形へ戻す。
/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'crypto';

export type PropDef = { id: string; type: string; options?: { id: string; name: string; color: string }[] };
export type Schema = Record<string, PropDef>;
export type Row = {
  id: string;
  db_id: string | null;
  parent_id: string | null;
  props: Record<string, any>;
  icon?: any;
  created_at: string | Date;
  edited_at: string | Date;
  archived: boolean;
};

/** Notion が 400 validation_error を返す入力 */
export class InvalidRequest extends Error {}

export const nid = (id: unknown): string => String(id ?? '').replace(/-/g, '').toLowerCase();
export function dashed(id: string): string {
  const s = nid(id);
  if (s.length !== 32) return id;
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}
export const newId = (): string => nid(randomUUID());
const iso = (d: string | Date): string => new Date(d).toISOString();

// ─── 文字列（rich_text / title）───
// 装飾なし1区切り → 文字列。それ以外 → { t: 全文, seg: [文字列 | {t,l,a} | {raw}] }
const PLAIN = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' };

export function packText(arr: any): any {
  if (!Array.isArray(arr) || !arr.length) return undefined;
  const seg = arr.map((x) => {
    if (x?.type && x.type !== 'text') return { raw: x, t: x.plain_text ?? '' };
    const t = String(x?.text?.content ?? x?.plain_text ?? '');
    const l = x?.text?.link?.url;
    const a = Object.fromEntries(
      Object.entries(x?.annotations ?? {}).filter(([k, v]) => v !== (PLAIN as Record<string, unknown>)[k])
    );
    if (!l && !Object.keys(a).length) return t;
    return { t, ...(l ? { l } : {}), ...(Object.keys(a).length ? { a } : {}) };
  });
  if (seg.length === 1 && typeof seg[0] === 'string') return seg[0] === '' ? undefined : seg[0];
  return { t: seg.map((s) => (typeof s === 'string' ? s : s.t)).join(''), seg };
}

export function unpackText(v: any): any[] {
  if (v == null || v === '') return [];
  const seg = typeof v === 'string' ? [v] : v.seg;
  return seg.map((s: any) => {
    if (s?.raw) return s.raw;
    const content = typeof s === 'string' ? s : s.t;
    const url = typeof s === 'string' ? null : s.l ?? null;
    return {
      type: 'text',
      text: { content, link: url ? { url } : null },
      annotations: { ...PLAIN, ...(typeof s === 'string' ? {} : s.a) },
      plain_text: content,
      href: url,
    };
  });
}

// Notion は日時を「.000+00:00」の形にそろえて返す
function normDate(s: unknown): string {
  const v = String(s);
  const m = v.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) return v;
  let tz = m[4] || 'Z';
  if (tz === 'Z') tz = '+00:00';
  else if (!tz.includes(':')) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
  return `${m[1]}${m[2] || ':00'}${m[3] ? `${m[3]}000`.slice(0, 4) : '.000'}${tz}`;
}

const READONLY = new Set(['created_time', 'last_edited_time', 'created_by', 'last_edited_by', 'formula', 'rollup', 'unique_id']);

/** 1列分: Notion の形（書き込み用・読み出し用どちらでも）→ 小さな形。空は undefined（列ごと持たない） */
export function packProp(name: string, type: string, v: any): any {
  const raw = Array.isArray(v) && (type === 'title' || type === 'rich_text') ? v : v?.[type];
  if (raw === undefined) throw new InvalidRequest(`${name} is expected to be ${type}.`);
  switch (type) {
    case 'title':
    case 'rich_text':
      return packText(raw);
    case 'select':
    case 'status':
      return raw?.name != null ? String(raw.name) : undefined;
    case 'multi_select':
      return raw?.length ? raw.map((o: any) => String(o.name)) : undefined;
    case 'date':
      if (!raw?.start) return undefined;
      return raw.end || raw.time_zone
        ? { s: normDate(raw.start), e: raw.end ? normDate(raw.end) : null, z: raw.time_zone ?? null }
        : normDate(raw.start);
    case 'number':
      if (raw === null) return undefined;
      if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new InvalidRequest(`${name} is expected to be number.`);
      return raw;
    case 'checkbox':
      return raw ? true : undefined;
    case 'url':
    case 'email':
    case 'phone_number':
      return raw == null || raw === '' ? undefined : String(raw);
    case 'relation':
      return raw?.length ? raw.map((r: any) => nid(r.id)) : undefined;
    case 'files':
    case 'people':
      return raw?.length ? raw : undefined;
    default:
      throw new InvalidRequest(`${name} (${type}) is not supported.`);
  }
}

/** 書き込み body.properties → { set: 値あり, unset: 空にする列 } */
export function packProps(given: Record<string, any>, schema: Schema): { set: Record<string, any>; unset: string[] } {
  const set: Record<string, any> = {};
  const unset: string[] = [];
  for (const [name, v] of Object.entries(given ?? {})) {
    if (v === undefined) continue;
    let key = name;
    if (!schema[key]) {
      // 「title」という名前、または列 id での指定も Notion は受け付ける
      const hit = Object.entries(schema).find(([, d]) => (name === 'title' && d.type === 'title') || d.id === name);
      if (!hit) throw new InvalidRequest(`${name} is not a property that exists.`);
      key = hit[0];
    }
    if (READONLY.has(schema[key].type)) continue;
    const packed = packProp(key, schema[key].type, v);
    if (packed === undefined) unset.push(key);
    else set[key] = packed;
  }
  return { set, unset };
}

function option(def: PropDef, name: string) {
  const o = def.options?.find((x) => x.name === name);
  return { id: o?.id ?? name, name, color: o?.color ?? 'default' };
}

function unpackProp(def: PropDef, v: any, row: Row): any {
  const base = { id: def.id, type: def.type };
  switch (def.type) {
    case 'title':
    case 'rich_text':
      return { ...base, [def.type]: unpackText(v) };
    case 'select':
    case 'status':
      return { ...base, [def.type]: v == null ? null : option(def, v) };
    case 'multi_select':
      return { ...base, multi_select: (v ?? []).map((n: string) => option(def, n)) };
    case 'date':
      if (v == null) return { ...base, date: null };
      return { ...base, date: typeof v === 'string' ? { start: v, end: null, time_zone: null } : { start: v.s, end: v.e, time_zone: v.z } };
    case 'checkbox':
      return { ...base, checkbox: !!v };
    case 'relation':
      return { ...base, relation: (v ?? []).map((id: string) => ({ id: dashed(id) })), has_more: false };
    case 'files':
    case 'people':
      return { ...base, [def.type]: v ?? [] };
    case 'created_time':
      return { ...base, created_time: iso(row.created_at) };
    case 'last_edited_time':
      return { ...base, last_edited_time: iso(row.edited_at) };
    default:
      return { ...base, [def.type]: v ?? null };
  }
}

/** DB の1行 → Notion API が返すページの形 */
export function toPage(row: Row, schema: Schema): any {
  return {
    object: 'page',
    id: dashed(row.id),
    created_time: iso(row.created_at),
    last_edited_time: iso(row.edited_at),
    parent: row.db_id
      ? { type: 'database_id', database_id: dashed(row.db_id) }
      : { type: 'page_id', page_id: dashed(row.parent_id ?? '') },
    archived: row.archived,
    in_trash: row.archived,
    icon: row.icon ?? null,
    cover: null,
    properties: Object.fromEntries(Object.entries(schema).map(([n, d]) => [n, unpackProp(d, row.props[n], row)])),
    url: `https://www.notion.so/${row.id}`,
  };
}

/** Notion のページ → DB に置く小さな形（コピー用） */
export function packPage(page: any): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [name, p] of Object.entries<any>(page.properties ?? {})) {
    if (READONLY.has(p.type)) continue;
    const v = packProp(name, p.type, p);
    if (v !== undefined) out[name] = v;
  }
  return out;
}

export function uidOf(props: Record<string, any>): string | null {
  const v = props['LINE_UserID'] ?? props['LINEユーザーID'];
  return v == null ? null : typeof v === 'string' ? v : v.t ?? null;
}

/** DB の列定義（Notion の databases の properties → 小さな形） */
export function packSchema(properties: Record<string, any>): Schema {
  const out: Schema = {};
  for (const [name, p] of Object.entries(properties ?? {})) {
    const type = p.type ?? Object.keys(p).find((k) => k !== 'id' && k !== 'name');
    if (!type) throw new InvalidRequest(`${name} has no type.`);
    const opts = p[type]?.options as any[] | undefined;
    out[name] = {
      id: p.id ?? (type === 'title' ? 'title' : newId().slice(0, 6)),
      type,
      ...(opts ? { options: opts.map((o) => ({ id: o.id ?? newId().slice(0, 6), name: o.name, color: o.color ?? 'default' })) } : {}),
    };
  }
  return out;
}

// ─── 検索 ───
const textOf = (v: any): string => (v == null ? '' : typeof v === 'object' ? String(v.t ?? '') : String(v));
const dateOf = (v: any): string | null => (v == null ? null : typeof v === 'object' ? v.s : v);
const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
/** 日本時間での日付 */
export const jstDay = (s: string): string => (isDay(s) ? s : new Date(Date.parse(s) + 9 * 3600_000).toISOString().slice(0, 10));

function dateCond(v: string | null, c: any): boolean {
  if (c.is_empty) return !v;
  if (c.is_not_empty) return !!v;
  if (!v) return false;
  const [op, target] = Object.entries<any>(c)[0] ?? [];
  // どちらかが日付だけなら日本時間の日付で、両方が時刻つきなら時刻で比べる
  const byDay = isDay(String(target)) || isDay(v);
  const a = byDay ? jstDay(v) : Date.parse(v);
  const b = byDay ? jstDay(String(target)) : Date.parse(String(target));
  switch (op) {
    case 'equals': return a === b;
    case 'before': return a < b;
    case 'after': return a > b;
    case 'on_or_before': return a <= b;
    case 'on_or_after': return a >= b;
    default: throw new InvalidRequest(`date filter ${op} is not supported.`);
  }
}
function textCond(s: string, c: any): boolean {
  const [op, x] = Object.entries<any>(c)[0] ?? [];
  const lo = s.toLowerCase();
  const t = String(x).toLowerCase();
  switch (op) {
    case 'is_empty': return s === '';
    case 'is_not_empty': return s !== '';
    case 'equals': return s === String(x);
    case 'does_not_equal': return s !== String(x);
    case 'contains': return lo.includes(t);
    case 'does_not_contain': return !lo.includes(t);
    case 'starts_with': return lo.startsWith(t);
    case 'ends_with': return lo.endsWith(t);
    default: throw new InvalidRequest(`text filter ${op} is not supported.`);
  }
}
function numCond(v: number | undefined, c: any): boolean {
  const [op, x] = Object.entries<any>(c)[0] ?? [];
  if (op === 'is_empty') return v == null;
  if (op === 'is_not_empty') return v != null;
  if (op === 'does_not_equal') return v !== x;
  if (v == null) return false;
  switch (op) {
    case 'equals': return v === x;
    case 'greater_than': return v > x;
    case 'less_than': return v < x;
    case 'greater_than_or_equal_to': return v >= x;
    case 'less_than_or_equal_to': return v <= x;
    default: throw new InvalidRequest(`number filter ${op} is not supported.`);
  }
}

const TEXT_KINDS = ['title', 'rich_text', 'url', 'email', 'phone_number'];
/** 条件の種類（rich_text など）と中身 */
function condOf(f: any): [string, any] {
  const kind = Object.keys(f).find((k) => k !== 'property' && k !== 'timestamp' && k !== 'type');
  if (!kind) throw new InvalidRequest('filter has no condition.');
  return [kind, f[kind]];
}
function colOf(f: any, schema: Schema): PropDef {
  const def = schema[f.property];
  if (!def) throw new InvalidRequest(`Could not find property with name or id: ${f.property}`);
  return def;
}

export function matches(row: Row, f: any, schema: Schema): boolean {
  if (!f || !Object.keys(f).length) return true;
  if (Array.isArray(f.and)) return f.and.every((x: any) => matches(row, x, schema));
  if (Array.isArray(f.or)) return f.or.some((x: any) => matches(row, x, schema));
  const [kind, c] = condOf(f);
  if (f.timestamp) return dateCond(iso(f.timestamp === 'created_time' ? row.created_at : row.edited_at), c);
  const def = colOf(f, schema);
  const v = row.props[f.property];
  if (TEXT_KINDS.includes(kind)) return textCond(textOf(v), c);
  switch (kind) {
    case 'select':
    case 'status':
      if (c.does_not_equal != null) return v !== c.does_not_equal;
      if (c.is_empty) return v == null;
      if (c.is_not_empty) return v != null;
      if (c.equals != null) return v === c.equals;
      break;
    case 'checkbox':
      return c.equals != null ? !!v === c.equals : !!v !== c.does_not_equal;
    case 'number':
      return numCond(v, c);
    case 'date':
      return dateCond(def.type === 'created_time' ? iso(row.created_at) : def.type === 'last_edited_time' ? iso(row.edited_at) : dateOf(v), c);
    case 'created_time':
      return dateCond(iso(row.created_at), c);
    case 'multi_select':
    case 'relation': {
      const list: string[] = v ?? [];
      const norm = (x: any) => (kind === 'relation' ? nid(x) : String(x));
      if (c.is_empty) return !list.length;
      if (c.is_not_empty) return !!list.length;
      if (c.contains != null) return list.includes(norm(c.contains));
      if (c.does_not_contain != null) return !list.includes(norm(c.does_not_contain));
    }
  }
  throw new InvalidRequest(`${kind} filter is not supported.`);
}

/**
 * 検索条件を SQL へ。DB から読む量を減らすのが目的で、必ず「本来の結果を含む」広めの条件にする。
 * exact=true の時だけ SQL の結果がそのまま答えになる（件数を SQL で切ってよい）。
 */
export function toSql(f: any, schema: Schema, params: unknown[]): { sql: string; exact: boolean } {
  if (!f || !Object.keys(f).length) return { sql: 'true', exact: true };
  for (const [key, joiner] of [['and', ' and '], ['or', ' or ']] as const) {
    if (Array.isArray(f[key])) {
      const parts = f[key].map((x: any) => toSql(x, schema, params));
      if (!parts.length) return { sql: 'true', exact: true };
      return { sql: `(${parts.map((p: any) => p.sql).join(joiner)})`, exact: parts.every((p: any) => p.exact) };
    }
  }
  if (f.timestamp) return { sql: 'true', exact: false };
  const [kind, c] = condOf(f);
  colOf(f, schema);
  const p = (v: unknown) => `$${params.push(v)}`;
  const [op, x] = Object.entries<any>(c)[0] ?? [];
  if (op === 'is_not_empty' && kind !== 'number') return { sql: `props ? ${p(f.property)}::text`, exact: true };
  if (op === 'is_empty' && kind !== 'number') return { sql: `not (props ? ${p(f.property)}::text)`, exact: true };
  if (TEXT_KINDS.includes(kind) && op === 'equals' && x !== '') {
    if (f.property === 'LINE_UserID' || (f.property === 'LINEユーザーID' && !schema['LINE_UserID'])) {
      return { sql: `uid = ${p(String(x))}`, exact: true };
    }
    const n = p(f.property);
    return { sql: `coalesce(props->${n}::text->>'t', props->>${n}::text) = ${p(String(x))}`, exact: true };
  }
  if ((kind === 'select' || kind === 'status') && op === 'equals') {
    return { sql: `props->>${p(f.property)}::text = ${p(String(x))}`, exact: true };
  }
  if (kind === 'checkbox' && op === 'equals') {
    return { sql: `${x ? '' : 'not '}(props ? ${p(f.property)}::text)`, exact: true };
  }
  if (kind === 'date' && ['equals', 'before', 'after', 'on_or_before', 'on_or_after'].includes(op) && schema[f.property].type === 'date') {
    const shift = (d: number) => new Date(Date.parse(jstDay(String(x))) + d * 86400_000).toISOString().slice(0, 10);
    const n = p(f.property);
    const day = `left(coalesce(props->${n}::text->>'s', props->>${n}::text), 10)`;
    const lo = op === 'equals' || op === 'after' || op === 'on_or_after' ? `${day} >= ${p(shift(-2))}` : null;
    const hi = op === 'equals' || op === 'before' || op === 'on_or_before' ? `${day} <= ${p(shift(2))}` : null;
    return { sql: `(${[lo, hi].filter(Boolean).join(' and ')})`, exact: false };
  }
  return { sql: 'true', exact: false };
}

// ─── 並べ替え・ページ送り ───
function sortVal(row: Row, s: any, schema: Schema): string | number | null {
  if (s.timestamp) return iso(s.timestamp === 'created_time' ? row.created_at : row.edited_at);
  const def = colOf(s, schema);
  const v = row.props[s.property];
  if (def.type === 'created_time') return iso(row.created_at);
  if (def.type === 'last_edited_time') return iso(row.edited_at);
  if (def.type === 'checkbox') return v ? 1 : 0;
  if (def.type === 'number') return v ?? null;
  if (def.type === 'date') return dateOf(v);
  // 選択肢は Notion では定義順に並ぶ
  if (def.type === 'select' && v != null) {
    const i = def.options?.findIndex((o) => o.name === v) ?? -1;
    return i < 0 ? 9999 : i;
  }
  return textOf(v) || null;
}
const isDateLike = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(T|$)/.test(v);

export function sortRows(rows: Row[], sorts: any[] | undefined, schema: Schema): Row[] {
  const ss = [...(sorts ?? []), { timestamp: 'created_time', direction: 'descending' }];
  return rows
    .map((r) => ({ r, k: ss.map((s) => sortVal(r, s, schema)) }))
    .sort((x, y) => {
      for (let i = 0; i < ss.length; i++) {
        const a = x.k[i];
        const b = y.k[i];
        if (a === b) continue;
        if (a == null) return 1; // 空は常に最後
        if (b == null) return -1;
        const [p, q] = isDateLike(a) && isDateLike(b) ? [Date.parse(a), Date.parse(b)] : [a, b];
        if (p !== q) return (p < q ? -1 : 1) * (ss[i].direction === 'descending' ? -1 : 1);
      }
      return x.r.id < y.r.id ? -1 : 1;
    })
    .map((x) => x.r);
}

export const pageSize = (n: unknown): number => Math.max(1, Math.min(100, Number(n) || 100));
export const readCursor = (c: unknown): number => {
  if (!c) return 0;
  const s = Buffer.from(String(c), 'base64url').toString();
  if (!/^\d{1,9}$/.test(s)) throw new InvalidRequest('start_cursor is invalid.');
  return Number(s);
};
export function listOf(results: any[], start: number, hasMore: boolean) {
  return {
    object: 'list',
    results,
    has_more: hasMore,
    next_cursor: hasMore ? Buffer.from(String(start + results.length)).toString('base64url') : null,
  };
}

// ─── 本文（個人シートの表など）───
/** ブロックの中身。文字の部分だけ小さくする */
export function packBlockData(d: any): any {
  const out: any = {};
  for (const [k, v] of Object.entries<any>(d ?? {})) {
    if (k === 'children') continue;
    if ((k === 'rich_text' || k === 'caption') && Array.isArray(v)) out[k] = packText(v) ?? '';
    else if (k === 'cells' && Array.isArray(v)) out[k] = v.map((c: any) => packText(c) ?? '');
    else out[k] = v;
  }
  return out;
}
export function unpackBlockData(d: any): any {
  const out: any = {};
  for (const [k, v] of Object.entries<any>(d ?? {})) {
    if (k === 'rich_text' || k === 'caption') out[k] = unpackText(v);
    else if (k === 'cells') out[k] = v.map(unpackText);
    else out[k] = v;
  }
  return out;
}
