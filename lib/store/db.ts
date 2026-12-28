// Notion API と同じ操作を Neon 上で行う（入口は ./index.ts）
/* eslint-disable @typescript-eslint/no-explicit-any */
import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import { waitUntil } from '@vercel/functions';
import {
  type Row, type Schema, InvalidRequest, dashed, listOf, matches, newId, nid, packBlockData, packProps, packSchema,
  packText, pageSize, readCursor, sortRows, toPage, toSql, uidOf, unpackBlockData, unpackText,
} from './shape';

export type StoreResponse = { status: number; body: any };
type Ids = { id: string; children?: Ids[] };

let client: NeonQueryFunction<false, false> | null = null;
export function db(): NeonQueryFunction<false, false> {
  if (!client) {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!url) throw new Error('DATABASE_URL 未設定');
    client = neon(url);
  }
  return client;
}

/** 本番とそれ以外は同じ DB を使うため、必ずこの値で分ける */
export function space(): string {
  return process.env.VERCEL_ENV === 'production' ? 'production' : 'staging';
}

const COLS = 'id, db_id, parent_id, props, icon, created_at, edited_at, archived';
const SHEET_SCHEMA: Schema = { title: { id: 'title', type: 'title' } }; // DB に属さないページ
const fail = (status: number, code: string, message: string): StoreResponse => ({
  status,
  body: { object: 'error', status, code, message },
});
const notFound = (what: string) => fail(404, 'object_not_found', `Could not find ${what} (DB)`);

// 列の定義はほぼ変わらないので、起動中のインスタンスで覚えておく
const schemas = new Map<string, { title: string; props: Schema; until: number }>();
async function loadDb(id: string): Promise<{ title: string; props: Schema } | null> {
  const key = `${space()}:${id}`;
  const hit = schemas.get(key);
  if (hit && hit.until > Date.now()) return hit;
  const [r] = await db().query('select title, props from nx_databases where space=$1 and id=$2', [space(), id]);
  if (!r) return null;
  const v = { title: r.title as string, props: r.props as Schema, until: Date.now() + 10 * 60_000 };
  schemas.set(key, v);
  return v;
}

/** 書き込みと「控えへ送る待ち行列」への追加を、必ず一緒に確定させる */
async function commit(queries: [string, unknown[]][], op: { method: string; path: string; body: any; ids?: Ids[] }) {
  const sql = db();
  const all: [string, unknown[]][] = [
    ...queries,
    ['insert into nx_outbox(space, method, path, body, ids) values($1,$2,$3,$4::jsonb,$5::jsonb)',
      [space(), op.method, op.path, JSON.stringify(op.body ?? {}), JSON.stringify(op.ids ?? [])]],
  ];
  const res = await sql.transaction(all.map(([q, p]) => sql.query(q, p)));
  scheduleBackup();
  return res as any[][];
}

function scheduleBackup() {
  try {
    waitUntil(import('./backup').then((m) => m.drainOutbox()).catch((e) => console.error('[store] 控え送信に失敗', e)));
  } catch {
    // リクエストの外（cron の一部・テスト）。次の書き込みか日次 cron が送る
  }
}

// ─── 本文ブロック ───
type BlockRow = { id: string; parent_id: string; pos: number; type: string; data: any };
/** 書き込み用の children → 行の配列（入れ子も平らにする）と、控え用の id の木 */
export function flattenBlocks(children: any[], parentId: string, posOf: (i: number) => number): { rows: BlockRow[]; ids: Ids[] } {
  const rows: BlockRow[] = [];
  const ids = (children ?? []).map((b, i) => {
    const type = b.type ?? Object.keys(b).find((k) => k !== 'object' && k !== 'children');
    const id = newId();
    rows.push({ id, parent_id: parentId, pos: posOf(i), type, data: packBlockData(b[type]) });
    const sub = flattenBlocks(b[type]?.children ?? b.children ?? [], id, (n) => n + 1);
    rows.push(...sub.rows);
    return sub.ids.length ? { id, children: sub.ids } : { id };
  });
  return { rows, ids };
}
const insertBlocks = (rows: BlockRow[]): [string, unknown[]] => [
  `insert into nx_blocks(space, id, parent_id, pos, type, data)
   select $1, x.id, x.parent_id, x.pos, x.type, x.data
   from jsonb_to_recordset($2::jsonb) as x(id text, parent_id text, pos float8, type text, data jsonb)`,
  [space(), JSON.stringify(rows)],
];
const toBlock = (r: any) => ({
  object: 'block',
  id: dashed(r.id),
  parent: { type: 'block_id', block_id: dashed(r.parent_id) },
  created_time: new Date(r.created_at ?? Date.now()).toISOString(),
  last_edited_time: new Date(r.edited_at ?? Date.now()).toISOString(),
  has_children: !!r.has_children,
  archived: !!r.archived,
  in_trash: !!r.archived,
  type: r.type,
  [r.type]: unpackBlockData(r.data),
});
const BLOCK_SQL = `select b.*, exists(select 1 from nx_blocks c where c.space=b.space and c.parent_id=b.id and not c.archived) as has_children
  from nx_blocks b where b.space=$1`;

// ─── 各操作 ───
async function queryDatabase(dbId: string, body: any): Promise<StoreResponse> {
  const d = await loadDb(dbId);
  if (!d) return notFound(`database ${dbId}`);
  const size = pageSize(body?.page_size);
  const start = readCursor(body?.start_cursor);
  const params: unknown[] = [space(), dbId];
  const where = toSql(body?.filter, d.props, params);
  const base = `select ${COLS} from nx_pages where space=$1 and db_id=$2 and not archived and ${where.sql}`;
  const sorts: any[] = body?.sorts ?? [];
  if (where.exact && (!sorts.length || (sorts.length === 1 && sorts[0].timestamp === 'created_time'))) {
    const dir = sorts[0]?.direction === 'ascending' ? 'asc' : 'desc';
    const rows = (await db().query(`${base} order by created_at ${dir}, id limit ${size + 1} offset ${start}`, params)) as Row[];
    return { status: 200, body: listOf(rows.slice(0, size).map((r) => toPage(r, d.props)), start, rows.length > size) };
  }
  const rows = ((await db().query(base, params)) as Row[]).filter((r) => matches(r, body?.filter, d.props));
  const sorted = sortRows(rows, sorts, d.props);
  const out = sorted.slice(start, start + size).map((r) => toPage(r, d.props));
  return { status: 200, body: listOf(out, start, start + size < sorted.length) };
}

async function createPage(body: any): Promise<StoreResponse> {
  const dbId = nid(body?.parent?.database_id);
  const parentId = nid(body?.parent?.page_id);
  const d = dbId ? await loadDb(dbId) : { title: '', props: SHEET_SCHEMA };
  if (!d || (!dbId && !parentId)) return notFound(`database ${dbId}`);
  const { set } = packProps(body.properties, d.props);
  const id = newId();
  const { rows, ids } = flattenBlocks(body.children ?? [], id, (i) => i + 1);
  const queries: [string, unknown[]][] = [
    [`insert into nx_pages(space, id, db_id, parent_id, props, uid, icon) values($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb) returning ${COLS}`,
      [space(), id, dbId || null, parentId || null, JSON.stringify(set), uidOf(set), body.icon ? JSON.stringify(body.icon) : null]],
  ];
  if (rows.length) queries.push(insertBlocks(rows));
  const [[row]] = await commit(queries, { method: 'POST', path: '/pages', body, ids: [ids.length ? { id, children: ids } : { id }] });
  return { status: 200, body: toPage(row as Row, d.props) };
}

async function getPageRow(id: string): Promise<{ row: Row; schema: Schema } | null> {
  const [row] = (await db().query(`select ${COLS} from nx_pages where space=$1 and id=$2`, [space(), id])) as Row[];
  if (!row) return null;
  const d = row.db_id ? await loadDb(row.db_id) : null;
  return { row, schema: d?.props ?? SHEET_SCHEMA };
}

async function updatePage(id: string, body: any): Promise<StoreResponse> {
  const cur = await getPageRow(id);
  if (!cur) return notFound(`page ${id}`);
  const { set, unset } = packProps(body?.properties ?? {}, cur.schema);
  const archived = body?.archived ?? body?.in_trash ?? null;
  // 変えた列だけを DB 側で重ねる（同時に別の列が書かれても消えない）
  const uidTouched = ['LINE_UserID', 'LINEユーザーID'].some((k) => k in set || unset.includes(k));
  const [[row]] = await commit(
    [[`update nx_pages set props=(props || $3::jsonb) - $4::text[], archived=coalesce($5::boolean, archived),
         uid=case when $6::boolean then $7::text else uid end, edited_at=now()
       where space=$1 and id=$2 returning ${COLS}`,
      [space(), id, JSON.stringify(set), unset, archived, uidTouched, uidTouched ? uidOf(set) : null]]],
    { method: 'PATCH', path: `/pages/${id}`, body }
  );
  return { status: 200, body: toPage(row as Row, cur.schema) };
}

async function createDatabase(body: any): Promise<StoreResponse> {
  const id = newId();
  const props = packSchema(body?.properties);
  const title = body?.title ? unpackText(packText(body.title)).map((t) => t.plain_text).join('') : '';
  const parentId = nid(body?.parent?.page_id);
  await commit(
    [['insert into nx_databases(space, id, title, parent_id, props) values($1,$2,$3,$4,$5::jsonb)',
      [space(), id, title, parentId || null, JSON.stringify(props)]]],
    { method: 'POST', path: '/databases', body, ids: [{ id }] }
  );
  return { status: 200, body: databaseBody(id, title, props) };
}
function databaseBody(id: string, title: string, props: Schema) {
  return {
    object: 'database',
    id: dashed(id),
    title: unpackText(title),
    properties: Object.fromEntries(
      Object.entries(props).map(([n, d]) => [n, { id: d.id, name: n, type: d.type, [d.type]: d.options ? { options: d.options } : {} }])
    ),
    url: `https://www.notion.so/${id}`,
  };
}

async function listChildren(id: string, qs: URLSearchParams): Promise<StoreResponse> {
  const size = pageSize(qs.get('page_size'));
  const start = readCursor(qs.get('start_cursor'));
  const rows = (await db().query(
    `${BLOCK_SQL} and b.parent_id=$2 and not b.archived order by b.pos, b.id limit ${size + 1} offset ${start}`,
    [space(), id]
  )) as any[];
  if (!rows.length && !start) {
    const [hit] = await db().query(
      'select 1 from nx_pages where space=$1 and id=$2 union all select 1 from nx_blocks where space=$1 and id=$2', [space(), id]);
    if (!hit) return notFound(`block ${id}`);
  }
  return { status: 200, body: listOf(rows.slice(0, size).map(toBlock), start, rows.length > size) };
}

async function appendChildren(id: string, body: any): Promise<StoreResponse> {
  const sql = db();
  const [r] = await sql.query(
    `select (select max(pos) from nx_blocks where space=$1 and parent_id=$2) as last,
            a.pos as after_pos,
            (select min(pos) from nx_blocks where space=$1 and parent_id=$2 and pos>a.pos) as next_pos,
            exists(select 1 from nx_pages where space=$1 and id=$2) or exists(select 1 from nx_blocks where space=$1 and id=$2) as found
     from (select 1) one left join nx_blocks a on a.space=$1 and a.parent_id=$2 and a.id=$3`,
    [space(), id, nid(body?.after)]
  );
  if (!r.found) return notFound(`block ${id}`);
  if (body?.after && r.after_pos == null) return notFound(`block ${body.after}`);
  const children: any[] = body?.children ?? [];
  const from = r.after_pos ?? r.last ?? 0;
  const step = r.next_pos != null ? (r.next_pos - from) / (children.length + 1) : 1;
  const { rows, ids } = flattenBlocks(children, id, (i) => from + (i + 1) * step);
  if (rows.length) await commit([insertBlocks(rows)], { method: 'PATCH', path: `/blocks/${id}/children`, body, ids });
  const kids = new Set(rows.map((x) => x.parent_id));
  const added = rows.filter((x) => x.parent_id === id).map((x) => toBlock({ ...x, has_children: kids.has(x.id) }));
  return { status: 200, body: listOf(added, 0, false) };
}

async function getBlock(id: string): Promise<any | null> {
  const [r] = await db().query(`${BLOCK_SQL} and b.id=$2`, [space(), id]);
  return r ?? null;
}
async function updateBlock(method: string, id: string, body: any): Promise<StoreResponse> {
  const cur = await getBlock(id);
  if (!cur) return notFound(`block ${id}`);
  const archived = method === 'DELETE' ? true : body?.archived ?? body?.in_trash ?? cur.archived;
  const data = { ...cur.data, ...packBlockData(body?.[cur.type]) };
  await commit(
    [['update nx_blocks set data=$3::jsonb, archived=$4, edited_at=now() where space=$1 and id=$2', [space(), id, JSON.stringify(data), archived]]],
    { method, path: `/blocks/${id}`, body }
  );
  return { status: 200, body: toBlock({ ...cur, data, archived, edited_at: new Date() }) };
}

/** Notion API の1リクエスト（path は /v1 を除いた部分）を DB で処理する */
export async function handleRequest(method: string, path: string, body?: any): Promise<StoreResponse> {
  const m = method.toUpperCase();
  const [pathname, search = ''] = path.split('?');
  const hit = pathname.match(/^\/(databases|pages|blocks)(?:\/([0-9a-fA-F-]{32,36}))?(?:\/(query|children))?\/?$/);
  try {
    if (hit) {
      const [, kind, rawId, sub] = hit;
      const id = nid(rawId);
      switch (`${m} ${kind}${id ? '/id' : ''}${sub ? `/${sub}` : ''}`) {
        case 'POST databases/id/query': return await queryDatabase(id, body);
        case 'POST databases': return await createDatabase(body);
        case 'GET databases/id': {
          const d = await loadDb(id);
          return d ? { status: 200, body: databaseBody(id, d.title, d.props) } : notFound(`database ${id}`);
        }
        case 'POST pages': return await createPage(body);
        case 'GET pages/id': {
          const p = await getPageRow(id);
          return p ? { status: 200, body: toPage(p.row, p.schema) } : notFound(`page ${id}`);
        }
        case 'PATCH pages/id': return await updatePage(id, body);
        case 'GET blocks/id/children': return await listChildren(id, new URLSearchParams(search));
        case 'PATCH blocks/id/children': return await appendChildren(id, body);
        case 'GET blocks/id': {
          const b = await getBlock(id);
          return b ? { status: 200, body: toBlock(b) } : notFound(`block ${id}`);
        }
        case 'PATCH blocks/id':
        case 'DELETE blocks/id': return await updateBlock(m, id, body);
      }
    }
    return fail(400, 'invalid_request_url', `${m} ${pathname} is not supported (DB)`);
  } catch (e) {
    if (e instanceof InvalidRequest) return fail(400, 'validation_error', e.message);
    throw e;
  }
}
