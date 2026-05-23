// Stripe 料金計算と Notion ステータス変換のユニットテスト。
// 過去事故 (Volume tier 境界バグ・解約予約の判定漏れ) の再発防止を含む。
//
// 注: 解約予約パターン (cancel_at_period_end / cancel_at) の判定は
// `subscriptionStatusToNotion` 内では行われず、呼び出し側 webhook が直接
// Stripe.Subscription オブジェクトを参照して判定する設計のため、
// ここでは status → Notion 表示文字列のマッピングのみカバーする。
// 解約予約パターンの統合テストは将来 webhook テストで網羅予定。

import { describe, it, expect } from 'vitest';
import {
  getPlanTierBySeats,
  getUnitPriceByTier,
  getMonthlyTotal,
  subscriptionStatusToNotion,
  SUPPORT_FEE,
  MIN_SEATS,
  STANDARD_VOLUME_TIERS,
  getMinSeats,
} from '@/lib/stripe';

describe('定数', () => {
  it('SUPPORT_FEE は 5500', () => {
    expect(SUPPORT_FEE).toBe(5500);
  });
  it('MIN_SEATS は 3', () => {
    expect(MIN_SEATS).toBe(3);
    expect(getMinSeats()).toBe(3);
  });
});

describe('getPlanTierBySeats', () => {
  it('20席以下は Starter', () => {
    expect(getPlanTierBySeats(1)).toBe('Starter');
    expect(getPlanTierBySeats(20)).toBe('Starter');
  });
  it('21〜50席は Growth', () => {
    expect(getPlanTierBySeats(21)).toBe('Growth');
    expect(getPlanTierBySeats(50)).toBe('Growth');
  });
  it('51席以上は Scale', () => {
    expect(getPlanTierBySeats(51)).toBe('Scale');
    expect(getPlanTierBySeats(1000)).toBe('Scale');
  });
});

describe('getUnitPriceByTier', () => {
  it('Starter ¥2750', () => {
    expect(getUnitPriceByTier('Starter')).toBe(2750);
  });
  it('Growth ¥2200', () => {
    expect(getUnitPriceByTier('Growth')).toBe(2200);
  });
  it('Scale ¥1650', () => {
    expect(getUnitPriceByTier('Scale')).toBe(1650);
  });
});

describe('getMonthlyTotal', () => {
  it('Starter 10席: サポート費5500 + 27500 = 33000', () => {
    const r = getMonthlyTotal(10);
    expect(r.tier).toBe('Starter');
    expect(r.unitPrice).toBe(2750);
    expect(r.perUserSubtotal).toBe(27500);
    expect(r.total).toBe(33000);
  });
  it('Growth 30席: 5500 + 30*2200 = 71500', () => {
    const r = getMonthlyTotal(30);
    expect(r.tier).toBe('Growth');
    expect(r.total).toBe(71500);
  });
  it('Scale 100席: 5500 + 100*1650 = 170500', () => {
    const r = getMonthlyTotal(100);
    expect(r.tier).toBe('Scale');
    expect(r.total).toBe(170500);
  });
  it('境界 20席は Starter, 21席は Growth', () => {
    expect(getMonthlyTotal(20).tier).toBe('Starter');
    expect(getMonthlyTotal(21).tier).toBe('Growth');
  });
});

describe('STANDARD_VOLUME_TIERS', () => {
  it('段階表は 20/50/Infinity', () => {
    expect(STANDARD_VOLUME_TIERS[0].upTo).toBe(20);
    expect(STANDARD_VOLUME_TIERS[1].upTo).toBe(50);
    expect(STANDARD_VOLUME_TIERS[2].upTo).toBe(Infinity);
  });
  it('単価は 2750/2200/1650', () => {
    expect(STANDARD_VOLUME_TIERS[0].unitAmount).toBe(2750);
    expect(STANDARD_VOLUME_TIERS[1].unitAmount).toBe(2200);
    expect(STANDARD_VOLUME_TIERS[2].unitAmount).toBe(1650);
  });
});

describe('subscriptionStatusToNotion', () => {
  it('active → 有効', () => {
    expect(subscriptionStatusToNotion('active')).toBe('有効');
  });
  it('trialing → お試し', () => {
    // 事故再現防止: trial 期間中はお試し表示。trial 解約は別ロジック (webhook で cancel_at を見る)
    expect(subscriptionStatusToNotion('trialing')).toBe('お試し');
  });
  it('past_due → 未払い', () => {
    expect(subscriptionStatusToNotion('past_due')).toBe('未払い');
  });
  it('unpaid → 期限切れ', () => {
    expect(subscriptionStatusToNotion('unpaid')).toBe('期限切れ');
  });
  it('canceled → 解約済み', () => {
    expect(subscriptionStatusToNotion('canceled')).toBe('解約済み');
  });
  it('incomplete / incomplete_expired → 期限切れ', () => {
    expect(subscriptionStatusToNotion('incomplete')).toBe('期限切れ');
    expect(subscriptionStatusToNotion('incomplete_expired')).toBe('期限切れ');
  });
  it('paused → キャンセル予定', () => {
    expect(subscriptionStatusToNotion('paused')).toBe('キャンセル予定');
  });
});
