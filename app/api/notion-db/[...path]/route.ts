// 食事管理GAS（LINE）用の窓口。Notion API と同じ URL・形で Neon を読み書きする。
//   https://api.notion.com/v1/... → https://app.fitmeal.jp/api/notion-db/v1/...
// 鍵は GAS がすでに Notion へ送っているものと同じ（NOTION_API_KEY）。DB が本体でない環境では 501 を返す。
import { timingSafeEqual, createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { isDbBackend } from '@/lib/store';
import { handleRequest } from '@/lib/store/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const err = (status: number, code: string, message: string) =>
  NextResponse.json({ object: 'error', status, code, message }, { status });
const digest = (s: string) => createHash('sha256').update(s).digest();

async function handle(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const key = process.env.NOTION_API_KEY;
  const given = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!key || !given || !timingSafeEqual(digest(given), digest(key))) return err(401, 'unauthorized', 'API token is invalid.');
  if (!isDbBackend()) return err(501, 'unsupported', 'DB is not the primary store here');
  const [version, ...rest] = (await ctx.params).path;
  if (version !== 'v1') return err(400, 'invalid_request_url', 'path must start with /v1');
  let body: unknown;
  const text = req.method === 'GET' ? '' : await req.text();
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    return err(400, 'invalid_json', 'Error parsing JSON body.');
  }
  try {
    const r = await handleRequest(req.method, `/${rest.join('/')}${req.nextUrl.search}`, body);
    return NextResponse.json(r.body, { status: r.status });
  } catch (e) {
    console.error('[notion-db]', req.method, rest.join('/'), e);
    return err(503, 'service_unavailable', 'DB is temporarily unavailable');
  }
}

export { handle as GET, handle as POST, handle as PATCH, handle as DELETE };
