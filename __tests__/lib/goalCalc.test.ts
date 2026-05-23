// 目標 kcal / PFC 自動計算ロジックのユニットテスト。
// Mifflin-St Jeor 式 + 活動係数 + プラン別マクロを検証する。

import { describe, it, expect } from 'vitest';
import {
  calcBmr,
  calcGoals,
  activityFactor,
  daysUntil,
  ACTIVITY_LEVELS,
} from '@/lib/goalCalc';

describe('activityFactor', () => {
  it.each(ACTIVITY_LEVELS.map((a) => [a.label, a.factor]))(
    '%s → %s',
    (label, factor) => {
      expect(activityFactor(label)).toBe(factor);
    }
  );

  it('未知ラベルはデフォルト 1.375 (軽い相当)', () => {
    expect(activityFactor('unknown')).toBe(1.375);
    expect(activityFactor(null)).toBe(1.375);
    expect(activityFactor(undefined)).toBe(1.375);
  });
});

describe('calcBmr', () => {
  it('男性は base + 5 (Mifflin-St Jeor)', () => {
    // 体重70kg・身長170cm・30歳・男 → 10*70 + 6.25*170 - 5*30 + 5 = 1617.5 → 1618
    expect(calcBmr({ gender: '男性', weightKg: 70, heightCm: 170, age: 30 })).toBe(1618);
  });

  it('女性は base - 161', () => {
    // 体重55kg・身長160cm・25歳・女 → 10*55 + 6.25*160 - 5*25 - 161 = 1264 → 1264
    expect(calcBmr({ gender: '女性', weightKg: 55, heightCm: 160, age: 25 })).toBe(1264);
  });

  it('性別未設定は中間値 -78', () => {
    // 体重60kg・身長165cm・30歳・null → 10*60 + 6.25*165 - 5*30 - 78 = 1403.25 → 1403
    expect(calcBmr({ gender: null, weightKg: 60, heightCm: 165, age: 30 })).toBe(1403);
  });
});

describe('daysUntil', () => {
  it('正しく日数を返す', () => {
    expect(daysUntil('2026-06-01', '2026-05-23')).toBe(9);
    expect(daysUntil('2026-05-23', '2026-05-23')).toBe(0);
  });

  it('過去日付は負の値', () => {
    expect(daysUntil('2026-05-20', '2026-05-23')).toBe(-3);
  });

  it('不正フォーマットは 0', () => {
    expect(daysUntil('', '2026-05-23')).toBe(0);
  });
});

describe('calcGoals', () => {
  const baseInput = {
    gender: '男性' as const,
    heightCm: 170,
    age: 30,
    activityLevel: '中等度',
    currentWeight: 75,
    targetWeight: 70,
    targetDate: '2026-08-01',
    today: '2026-05-23',
    plan: '減量',
  };

  it('必須フィールドが欠けると null', () => {
    expect(calcGoals({ ...baseInput, heightCm: null })).toBeNull();
    expect(calcGoals({ ...baseInput, age: null })).toBeNull();
    expect(calcGoals({ ...baseInput, currentWeight: null })).toBeNull();
  });

  it('減量プランで goalKcal < TDEE', () => {
    const r = calcGoals(baseInput);
    expect(r).not.toBeNull();
    expect(r!.bmr).toBeGreaterThan(0);
    expect(r!.tdee).toBeGreaterThan(r!.bmr);
    expect(r!.goalKcal).toBeLessThan(r!.tdee);
  });

  it('targetDate ありで dailyDeltaKcal が計算される（達成日逆算優先）', () => {
    const r = calcGoals(baseInput);
    expect(r!.dailyDeltaKcal).toBeLessThan(0); // 減量なので負
    expect(r!.remainingDays).toBeGreaterThan(0);
  });

  it('targetDate 未指定なら plan 補正が使われる（減量=-500・10刻み丸めで±10）', () => {
    const r = calcGoals({ ...baseInput, targetDate: null });
    expect(r!.remainingDays).toBe(0);
    const delta = r!.tdee - r!.goalKcal;
    expect(delta).toBeGreaterThanOrEqual(490);
    expect(delta).toBeLessThanOrEqual(510);
  });

  it('1日 ±1000kcal を超える減量は isUnsafeDeficit=true (警告のみ・値はそのまま)', () => {
    // 体重5kg減・残3日 → 約-12,800kcal/日
    const r = calcGoals({
      ...baseInput,
      targetDate: '2026-05-26',
      today: '2026-05-23',
      currentWeight: 75,
      targetWeight: 70,
    });
    expect(r!.isUnsafeDeficit).toBe(true);
    expect(r!.notes.length).toBeGreaterThan(0);
  });

  it('PFC は目標体重ベースで計算（減量目的なら未来の体重）', () => {
    const r = calcGoals(baseInput);
    // 減量 P:2.2g/kg × targetWeight (70) = 154
    expect(r!.goalP).toBeCloseTo(70 * 2.2, 0);
    // F:0.8g/kg × 70 = 56
    expect(r!.goalF).toBeCloseTo(70 * 0.8, 0);
    // C は (goalKcal - P*4 - F*9) / 4
    expect(r!.goalC).toBeGreaterThan(0);
  });

  it('筋肥大プランは高タンパク (P:2.5g/kg)', () => {
    const r = calcGoals({ ...baseInput, plan: '筋肥大', targetWeight: 75 });
    expect(r!.goalP).toBeCloseTo(75 * 2.5, 0);
  });

  it('現状維持プランは P:1.6g/kg', () => {
    const r = calcGoals({ ...baseInput, plan: '現状維持', targetWeight: 75 });
    expect(r!.goalP).toBeCloseTo(75 * 1.6, 0);
  });

  it('goalKcal は 10 刻みに丸められる', () => {
    const r = calcGoals(baseInput);
    expect(r!.goalKcal % 10).toBe(0);
  });

  it('plan 未指定でも targetWeight から自動判定', () => {
    const r = calcGoals({ ...baseInput, plan: null });
    expect(r).not.toBeNull();
    // targetWeight < currentWeight なので減量プランで P:2.2
    expect(r!.goalP).toBeCloseTo(70 * 2.2, 0);
  });
});
