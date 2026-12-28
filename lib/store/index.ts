// Notion API への入口（全ファイル共通）。
// DATA_BACKEND=db の環境では Neon が本体になり、Notion へは控えとして後から送る。
// それ以外（未設定）は今までどおり Notion へそのまま送る。
import { NextResponse } from 'next/server';

export function isDbBackend(): boolean {
  return process.env.DATA_BACKEND === 'db';
}

const API_PREFIX = 'https://api.notion.com/v1';

/** fetch(`https://api.notion.com/v1/...`) の置き換え。引数・戻り値は fetch と同じ */
export async function notionApiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (!isDbBackend()) return fetch(url, init);
  if (!url.startsWith(API_PREFIX)) throw new Error('notionApiFetch: Notion API 以外の URL');
  const { handleRequest } = await import('./db');
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
  const r = await handleRequest(init.method ?? 'GET', url.slice(API_PREFIX.length), body);
  return NextResponse.json(r.body, { status: r.status });
}
