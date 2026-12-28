// DB に書いた内容を、同じ順番で Notion（控え）へ送る
/* eslint-disable @typescript-eslint/no-explicit-any */
import { db, space } from './db';
import { nid } from './shape';

const LEASE_SEC = 60;
const MAX_TRIES = 8;
type Ids = { id: string; children?: Ids[] };

class NotionError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
async function notion(method: string, path: string, body?: any): Promise<any> {
  const res = await fetch(`https://api.notion.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.NOTION_API_KEY ?? ''}`,
      'Content-Type': 'application/json',
      'Notion-Version': '2022-06-28',
    },
    body: body && method !== 'GET' && method !== 'DELETE' ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new NotionError(res.status, `Notion API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

const ID_RE = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi;
/** 文中に出てくる DB 側の id を Notion 側の id に置き換える（親・挿入位置・本文中のリンクも） */
export function replaceIds(text: string, map: Map<string, string>): string {
  return text.replace(ID_RE, (s) => map.get(nid(s)) ?? s);
}

async function saveMap(pairs: [string, string][]) {
  if (!pairs.length) return;
  await db().query(
    `insert into nx_idmap(space, local_id, notion_id) select $1, x->>0, x->>1 from jsonb_array_elements($2::jsonb) x
     on conflict (space, local_id) do update set notion_id=excluded.notion_id`,
    [space(), JSON.stringify(pairs)]
  );
}
/** 作った本文の id を、並び順で対応づける（入れ子は Notion から読み直す） */
async function pairTree(ids: Ids[], results: any[], out: [string, string][]) {
  for (let i = 0; i < ids.length && i < results.length; i++) {
    out.push([ids[i].id, nid(results[i].id)]);
    if (ids[i].children?.length) await pairTree(ids[i].children!, await allChildren(results[i].id), out);
  }
}
async function allChildren(id: string): Promise<any[]> {
  const list: any[] = [];
  let cursor: string | null = null;
  do {
    const r: any = await notion('GET', `/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`);
    list.push(...r.results);
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
  return list;
}

async function sendOne(op: any): Promise<void> {
  const text = JSON.stringify(op.body ?? {});
  const found = [...new Set(`${op.path} ${text}`.match(ID_RE)?.map(nid) ?? [])];
  const rows = found.length
    ? await db().query('select local_id, notion_id from nx_idmap where space=$1 and local_id = any($2::text[])', [space(), found])
    : [];
  const map = new Map(rows.map((r: any) => [r.local_id as string, r.notion_id as string]));
  const res = await notion(op.method, replaceIds(op.path, map), JSON.parse(replaceIds(text, map)));
  const ids: Ids[] = op.ids ?? [];
  if (!ids.length) return;
  const pairs: [string, string][] = [];
  if (op.path.endsWith('/children')) await pairTree(ids, res.results ?? [], pairs);
  else {
    pairs.push([ids[0].id, nid(res.id)]);
    if (ids[0].children?.length) await pairTree(ids[0].children, await allChildren(res.id), pairs);
  }
  await saveMap(pairs);
}

export type DrainResult = { sent: number; failed: number; busy?: boolean; pending?: number };

/** 待ち行列を先頭から送る。同時に走るのは1つだけ（順番を守るため） */
export async function drainOutbox(maxMs = 25_000): Promise<DrainResult> {
  const result: DrainResult = { sent: 0, failed: 0 };
  if (process.env.NOTION_MIRROR === 'off' || !process.env.NOTION_API_KEY) return result;
  const sql = db();
  const deadline = Date.now() + maxMs;
  const owner = await sql.query(
    `insert into nx_lease(space, until) values($1, now() + interval '${LEASE_SEC} seconds')
     on conflict (space) do update set until=excluded.until where nx_lease.until < now() returning 1`, [space()]);
  if (!owner.length) return { ...result, busy: true }; // 送信中のものが続けて送る
  let stop = false;
  while (!stop) {
    const ops = await sql.query(
      'select id, method, path, body, ids, tries from nx_outbox where space=$1 and done_at is null order by id limit 20', [space()]);
    if (!ops.length) break;
    for (const op of ops) {
      if (Date.now() > deadline) { stop = true; break; }
      try {
        await sendOne(op);
        await sql.query('update nx_outbox set done_at=now(), error=null where id=$1', [op.id]);
        result.sent++;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // 混雑・一時障害は順番を守ったまま次回へ。内容の誤り（4xx）や繰り返しの失敗は記録して先へ進む
        const permanent = e instanceof NotionError && e.status < 500 && e.status !== 429 && e.status !== 409;
        const giveUp = permanent || op.tries + 1 >= MAX_TRIES;
        await sql.query(
          'update nx_outbox set tries=tries+1, error=$2, done_at=case when $3::boolean then now() else null end where id=$1',
          [op.id, msg.slice(0, 500), giveUp]);
        if (giveUp) { result.failed++; console.error('[store] 控えへ送れませんでした', op.id, op.method, op.path, msg.slice(0, 200)); }
        else { stop = true; break; }
      }
    }
  }
  await sql.query('update nx_lease set until=now() where space=$1', [space()]);
  if (!stop) {
    // 終わりかけに書かれたもの（書いた側は「送信中」と見て帰っている）を取りこぼさない
    const [late] = await sql.query('select 1 from nx_outbox where space=$1 and done_at is null limit 1', [space()]);
    if (late && deadline - Date.now() > 1000) {
      const more = await drainOutbox(deadline - Date.now());
      return { sent: result.sent + more.sent, failed: result.failed + more.failed };
    }
  }
  return result;
}

/** 日次: 送り残しを送り、送信済みの古い記録を消す（失敗分は残す） */
export async function dailyBackupMaintenance(): Promise<DrainResult> {
  const r = await drainOutbox(40_000);
  const sql = db();
  await sql.query("delete from nx_outbox where space=$1 and done_at < now() - interval '14 days' and error is null", [space()]);
  const [p] = await sql.query('select count(*)::int as n from nx_outbox where space=$1 and done_at is null', [space()]);
  return { ...r, pending: p.n as number };
}
