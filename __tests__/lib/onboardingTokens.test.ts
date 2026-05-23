// オーナー LINE userId 取得用一時トークンのユニットテスト。
// シングルユース・15分TTL・改ざん検知 (UUID v4) を検証する。

import { describe, it, expect, vi, afterEach } from 'vitest';
import { issueToken, consumeToken } from '@/lib/onboardingTokens';

afterEach(() => {
  vi.useRealTimers();
});

describe('issueToken / consumeToken', () => {
  it('発行したトークンを 1 回 consume できる', () => {
    const token = issueToken('tenant-a');
    expect(consumeToken(token)).toBe('tenant-a');
  });

  it('同じトークンを 2 回 consume すると 2 回目は null (シングルユース)', () => {
    const token = issueToken('tenant-b');
    expect(consumeToken(token)).toBe('tenant-b');
    expect(consumeToken(token)).toBeNull();
  });

  it('存在しないトークンは null', () => {
    expect(consumeToken('does-not-exist-token-' + Math.random())).toBeNull();
  });

  it('15 分経過後のトークンは null (TTL)', () => {
    const baseTime = Date.UTC(2026, 4, 23, 12, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    const token = issueToken('tenant-c');

    // 14分59秒後は有効
    vi.setSystemTime(baseTime + 14 * 60 * 1000 + 59 * 1000);
    // 別タイマー進行で issue する前に consume
    expect(consumeToken(token)).toBe('tenant-c'); // 一度消費される

    // 新しいトークンで TTL 超過テスト
    vi.setSystemTime(baseTime);
    const token2 = issueToken('tenant-d');
    vi.setSystemTime(baseTime + 15 * 60 * 1000 + 1); // 15分+1ms
    expect(consumeToken(token2)).toBeNull();
  });

  it('発行したトークンは UUID 形式 (改ざん検知)', () => {
    const token = issueToken('tenant-e');
    // UUID v4 形式: 8-4-4-4-12 hex
    expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  it('テナント横断: tenant-a で発行したトークンを別 tenantId として復元できない', () => {
    // 過去事故再現防止: トークン値だけが取得できても、ペイロード (tenantId) は
    // クライアント側でいじれない (サーバ側 Map のみが正解を握る)
    const tokenForA = issueToken('tenant-a');
    const result = consumeToken(tokenForA);
    expect(result).toBe('tenant-a');
    // 攻撃者が tenant-b のトークンを偽造しようとしても、同じ token は再利用できない
    expect(consumeToken(tokenForA)).toBeNull();
  });

  it('各 issue は別 UUID を返す (衝突なし)', () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 100; i++) {
      tokens.add(issueToken(`tenant-${i}`));
    }
    expect(tokens.size).toBe(100);
  });
});
