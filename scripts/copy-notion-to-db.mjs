// Notion → Neon（nx_*）へのコピーと照合。Notion は読むだけ。
// 使い方（.env.local を読み込んだうえで）:
//   node scripts/copy-notion-to-db.mjs staging            コピーして照合
//   node scripts/copy-notion-to-db.mjs production --check 照合だけ
//   --no-sheets … 個人シートの本文を除く
// すでに DB を本体として使い始めた space（待ち行列に記録がある）には、--force なしでは書かない。
import { neon } from '@neondatabase/serverless';
import { nid, packPage, packSchema, packBlockData, toPage, uidOf, unpackBlockData } from '../lib/store/shape.ts';

const [space, ...flags] = process.argv.slice(2);
if (!['staging', 'production'].includes(space)) throw new Error('staging か production を指定してください');
const checkOnly = flags.includes('--check');
const withSheets = !flags.includes('--no-sheets');

const TENANTS = '4468b0213fd04328b93c13e71fd3dde7';
const SHARED = [TENANTS, '5962b6528bb04451afdbf54122cffabc', '36fa47a8738d8126beb1d41587653adb'];
const DBS = {
  staging: [...SHARED, '31cbec9f4d6d495cbcf5352b4a102954', '5ee5841e440f497987db8df44ad1da15', '5792ca16741248d7af1d31d2e5f935a8',
    '380a47a8738d81b59b11deceab1995b6', '370a47a8738d81c0a1cfcbedaca3466d', '36fa47a8738d810ba330fbad3a74b5d3',
    '36fa47a8738d815f8ceecdb1f9208f98', '8f139a303da646089f15ea3219c0d1b8', '5eefac1e61404a38a1b4b93a5a17f489',
    'deee2127823d4f96bc0fc3516887c5c3'],
  production: [...SHARED, '2d6ec0c0531b4ef6a4c396baa6807546', '8719d5ab23074ea5bf6e77fde352db86', '9caa86778586437eb39336623df9e65f',
    '381a47a8738d81b7869bf0390262186f', '370a47a8738d819793c7e14c960d3f74', '36e7034aaddc46e68dc0d78d56840ac0',
    'ae40c5c373d44e569a9e3a74318f755d', 'b74788a742a44ed78081d6536c427ce3', 'cdcfe37b69714617be8628c81563920a',
    'dbce4fc2e58d4a4b933d512f92e3a0de', '360a47a8738d81b5b8bae30558c9f571', '360a47a8738d81b5bd55ee5b46d4ea56'],
}[space];
// 個人シートの場所: 顧客DB の「食事記録リンク」。食事管理GAS はジム側の顧客DB（7324…）のリンクも使う
const SHEET_SOURCES = { staging: ['31cbec9f4d6d495cbcf5352b4a102954'], production: ['2d6ec0c0531b4ef6a4c396baa6807546', '7324e5a590ad46a595f0c6fc58c34816'] }[space];

const sql = neon(process.env.DATABASE_URL);
let slot = Promise.resolve();
async function notion(method, path, body, tries = 0) {
  await (slot = slot.then(() => new Promise((r) => setTimeout(r, 340)))); // Notion の上限は毎秒3回
  const res = await fetch(`https://api.notion.com/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${process.env.NOTION_API_KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.ok) return res.json();
  if ((res.status === 429 || res.status >= 500) && tries < 5) {
    await new Promise((r) => setTimeout(r, 1000 * 2 ** tries));
    return notion(method, path, body, tries + 1);
  }
  const e = new Error(`Notion ${res.status} ${path}: ${(await res.text()).slice(0, 200)}`);
  e.status = res.status;
  throw e;
}
async function all(method, path, body) {
  const out = [];
  let cursor;
  do {
    const r = method === 'POST'
      ? await notion('POST', path, { page_size: 100, ...body, ...(cursor ? { start_cursor: cursor } : {}) })
      : await notion('GET', `${path}?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`);
    out.push(...r.results);
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
  return out;
}

if (!checkOnly && !flags.includes('--force')) {
  const [x] = await sql.query('select count(*)::int n from nx_outbox where space=$1', [space]);
  if (x.n) throw new Error(`${space} はすでに DB を本体として使っています（書き込み ${x.n} 件）。上書きを避けるため中止しました`);
}

// ─── コピー ───
async function savePages(rows) {
  for (let i = 0; i < rows.length; i += 300) {
    await sql.query(
      `insert into nx_pages(space,id,db_id,parent_id,props,uid,icon,created_at,edited_at)
       select $1,x.* from jsonb_to_recordset($2::jsonb) as x(id text,db_id text,parent_id text,props jsonb,uid text,icon jsonb,created_at timestamptz,edited_at timestamptz)
       on conflict (space,id) do update set db_id=excluded.db_id,parent_id=excluded.parent_id,props=excluded.props,uid=excluded.uid,
         icon=excluded.icon,created_at=excluded.created_at,edited_at=excluded.edited_at,archived=false`,
      [space, JSON.stringify(rows.slice(i, i + 300))]);
  }
}
const toRow = (p, dbId) => {
  const props = packPage(p);
  return { id: nid(p.id), db_id: dbId, parent_id: nid(p.parent?.page_id) || null, props, uid: uidOf(props), icon: p.icon ?? null, created_at: p.created_time, edited_at: p.last_edited_time };
};

// ─── 照合: DB から組み立て直した形と Notion の形を、全列で比べる ───
const text = (a) => (a ?? []).filter((t) => t.plain_text !== '').map((t) => [t.plain_text, t.href ?? null, t.annotations]);
function norm(p) {
  const v = p[p.type];
  switch (p.type) {
    case 'title': case 'rich_text': return text(v);
    case 'select': case 'status': return v && [v.name, v.id, v.color];
    case 'multi_select': return v.map((o) => [o.name, o.id, o.color]);
    case 'date': return v && [v.start, v.end, v.time_zone];
    case 'files': return v.map((f) => f.name);
    case 'relation': return v.map((r) => nid(r.id));
    case 'created_by': case 'last_edited_by': case 'formula': case 'rollup': return null;
    default: return v;
  }
}
// jsonb はキーの順番を並べ替えるため、順番に左右されない比べ方にする
const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

let bad = 0;
const report = (msg) => { if (++bad <= 20) console.log('  ✗', msg); };

async function doDatabase(dbId) {
  const def = await notion('GET', `/databases/${dbId}`);
  const title = def.title.map((t) => t.plain_text).join('');
  let pages = await all('POST', `/databases/${dbId}/query`);
  if (dbId === TENANTS) {
    // 本番とテストの店舗を互いに混ぜない（片方のデータにもう片方から触れないように）
    pages = pages.filter((p) => (p.properties.tenant_id.rich_text[0]?.plain_text === 'mewodas-staging') === (space === 'staging'));
  }
  const schema = packSchema(def.properties);
  if (!checkOnly) {
    await sql.query(
      `insert into nx_databases(space,id,title,parent_id,props,created_at) values($1,$2,$3,$4,$5::jsonb,$6)
       on conflict (space,id) do update set title=excluded.title,parent_id=excluded.parent_id,props=excluded.props`,
      [space, dbId, title, nid(def.parent?.page_id) || null, JSON.stringify(schema), def.created_time]);
    await savePages(pages.map((p) => toRow(p, dbId)));
  }
  const [saved] = await sql.query('select props from nx_databases where space=$1 and id=$2', [space, dbId]);
  const rows = await sql.query('select * from nx_pages where space=$1 and db_id=$2 and not archived', [space, dbId]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  let cells = 0;
  const before = bad;
  for (const p of pages) {
    const r = byId.get(nid(p.id));
    if (!r) { report(`${title}: ${p.id} が DB に無い`); continue; }
    byId.delete(r.id);
    const q = toPage(r, saved.props);
    if (q.created_time !== p.created_time) report(`${title}: ${p.id} 作成日時`);
    for (const [name, a] of Object.entries(p.properties)) {
      cells++;
      if (!q.properties[name] || canon(norm(a)) !== canon(norm(q.properties[name]))) report(`${title}: ${p.id} 列「${name}」`);
    }
  }
  for (const id of byId.keys()) report(`${title}: ${id} が Notion に無い`);
  console.log(`${bad === before ? '✓' : '✗'} ${title}  Notion ${pages.length} / DB ${rows.length} 件・${cells} 値`);
  return dbId;
}

async function doSheet(pageId) {
  let page;
  try { page = await notion('GET', `/pages/${pageId}`); } catch (e) {
    if (e.status === 404) return console.log(`－ 個人シート ${pageId} は Notion に無い（リンク切れ）`);
    throw e;
  }
  const rows = [];
  async function walk(parent) {
    const list = await all('GET', `/blocks/${parent}/children`);
    const nested = [];
    list.forEach((b, i) => {
      rows.push({ id: nid(b.id), parent_id: nid(parent), pos: i + 1, type: b.type, data: packBlockData(b[b.type]), created_at: b.created_time, edited_at: b.last_edited_time, src: b[b.type] });
      if (b.has_children && b.type !== 'child_page' && b.type !== 'child_database') nested.push(b.id);
    });
    await Promise.all(nested.map(walk));
  }
  await walk(pageId);
  if (!checkOnly) {
    await savePages([toRow(page, null)]);
    for (let i = 0; i < rows.length; i += 500) {
      await sql.query(
        `insert into nx_blocks(space,id,parent_id,pos,type,data,created_at,edited_at)
         select $1,x.* from jsonb_to_recordset($2::jsonb) as x(id text,parent_id text,pos float8,type text,data jsonb,created_at timestamptz,edited_at timestamptz)
         on conflict (space,id) do update set parent_id=excluded.parent_id,pos=excluded.pos,type=excluded.type,data=excluded.data,edited_at=excluded.edited_at,archived=false`,
        [space, JSON.stringify(rows.slice(i, i + 500).map(({ src: _src, ...r }) => r))]);
    }
  }
  const saved = new Map((await sql.query(
    `with recursive t as (select * from nx_blocks where space=$1 and parent_id=$2 and not archived
       union all select b.* from nx_blocks b join t on b.space=$1 and b.parent_id=t.id and not b.archived) select id,parent_id,pos,data from t`,
    [space, pageId])).map((r) => [r.id, r]));
  const before = bad;
  const view = (d) => canon(Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'children').map(([k, v]) => [k, k === 'rich_text' || k === 'caption' ? text(v) : k === 'cells' ? v.map(text) : v])));
  for (const r of rows) {
    const s = saved.get(r.id);
    saved.delete(r.id);
    if (!s || s.parent_id !== r.parent_id) report(`個人シート ${pageId}: ${r.id} が無い`);
    else if (view(unpackBlockData(s.data)) !== view(r.src)) report(`個人シート ${pageId}: ${r.type} ${r.id} の中身`);
  }
  if (saved.size) report(`個人シート ${pageId}: DB だけにある ${saved.size} 件`);
  console.log(`${bad === before ? '✓' : '✗'} 個人シート ${pageId}  ${rows.length} ブロック`);
}

const only = flags.find((f) => f.startsWith('--only='))?.slice(7).split(',');
await Promise.all((only ? DBS.filter((d) => only.includes(d)) : DBS).map(doDatabase));
if (withSheets) {
  const ids = new Set();
  for (const db of SHEET_SOURCES) {
    for (const p of await all('POST', `/databases/${db}/query`)) {
      const m = p.properties['食事記録リンク']?.url?.match(/([a-f0-9]{32})(?:[?#].*)?$/i);
      if (m) ids.add(m[1].toLowerCase());
    }
  }
  await Promise.all([...ids].map(doSheet));
}
console.log(bad ? `\n不一致 ${bad} 件` : '\nすべて一致');
process.exit(bad ? 1 : 0);
