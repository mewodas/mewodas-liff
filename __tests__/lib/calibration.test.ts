// PFC キャリブレーション集計ロジックのユニットテスト。
// 過去事故 (2026-05-18 PFC 過剰補正クレーム) の再発防止と、
// 顧客修正の混入バイアスを除外するロジックを検証する。

import { describe, it, expect } from 'vitest';
import {
  computeCalibrationSuggestion,
  CALIBRATION_MIN_SAMPLES,
  CALIBRATION_CLIP_MIN,
  CALIBRATION_CLIP_MAX,
} from '@/lib/calibration';
import type { CorrectionRecord } from '@/lib/notion';

function record(opts: {
  hasCorrection: boolean;
  correctedBy?: 'AI' | '顧客' | 'トレーナー' | null;
  ai?: { P: number; F: number; C: number };
  current?: { P: number; F: number; C: number };
}): CorrectionRecord {
  const ai = opts.ai ?? { P: 50, F: 30, C: 200 };
  const current = opts.current ?? ai;
  return {
    pageId: 'p',
    date: '2026-05-23',
    mealType: '朝食',
    customer: 'test',
    aiOriginal: { kcal: 1000, ...ai },
    current: { kcal: 1000, ...current },
    diff: { kcal: 0, P: 0, F: 0, C: 0 },
    hasCorrection: opts.hasCorrection,
    correctedBy: opts.correctedBy ?? (opts.hasCorrection ? 'トレーナー' : 'AI'),
  };
}

describe('computeCalibrationSuggestion', () => {
  it('サンプル数が最小未満なら updated=false で前回値を維持', () => {
    const records = Array.from({ length: 5 }, () => record({ hasCorrection: false }));
    const result = computeCalibrationSuggestion(records);
    expect(result.updated).toBe(false);
    expect(result.suggestion).toEqual({ P: 1.0, F: 1.0, C: 1.0 });
    expect(result.skipReason).toBeTruthy();
  });

  it('閾値ぴったり (30件) のサンプルで成立する', () => {
    const records = Array.from({ length: CALIBRATION_MIN_SAMPLES }, () =>
      record({ hasCorrection: false })
    );
    const result = computeCalibrationSuggestion(records);
    expect(result.updated).toBe(true);
    expect(result.sampleSize).toBe(CALIBRATION_MIN_SAMPLES);
  });

  it('未修正のみで構成された集計は係数 1.0 を返す（ratio=1 のため）', () => {
    const records = Array.from({ length: 50 }, () => record({ hasCorrection: false }));
    const result = computeCalibrationSuggestion(records);
    expect(result.updated).toBe(true);
    expect(result.suggestion.P).toBe(1.0);
    expect(result.suggestion.F).toBe(1.0);
    expect(result.suggestion.C).toBe(1.0);
    expect(result.uncorrectedCount).toBe(50);
    expect(result.trainerCorrectedCount).toBe(0);
  });

  it('顧客修正は除外される（バイアス混入防止）', () => {
    // 顧客修正 (除外される) を含むが、それを除いた残りが閾値未満になるケース
    const records = [
      ...Array.from({ length: 25 }, () =>
        record({ hasCorrection: true, correctedBy: '顧客', current: { P: 100, F: 60, C: 400 } })
      ),
      ...Array.from({ length: 5 }, () => record({ hasCorrection: false })),
    ];
    const result = computeCalibrationSuggestion(records);
    // 顧客修正25件は除外、残り5件のみ → 閾値未満
    expect(result.updated).toBe(false);
    expect(result.trainerCorrectedCount).toBe(0);
    expect(result.uncorrectedCount).toBe(5);
    expect(result.sampleSize).toBe(5);
  });

  it('トレーナー修正で AI が過小評価していたら係数 > 1 になる', () => {
    // current/ai = 1.2 という修正が50件
    const records = Array.from({ length: 50 }, () =>
      record({
        hasCorrection: true,
        correctedBy: 'トレーナー',
        ai: { P: 50, F: 30, C: 200 },
        current: { P: 60, F: 36, C: 240 }, // 1.2 倍
      })
    );
    const result = computeCalibrationSuggestion(records);
    expect(result.updated).toBe(true);
    expect(result.suggestion.P).toBeCloseTo(1.2, 1);
    expect(result.suggestion.F).toBeCloseTo(1.2, 1);
    expect(result.suggestion.C).toBeCloseTo(1.2, 1);
  });

  it('係数は CLIP_MIN..CLIP_MAX (0.7..1.3) でクリップされる（暴走防止）', () => {
    // 極端な ratio=2.0 を50件
    const records = Array.from({ length: 50 }, () =>
      record({
        hasCorrection: true,
        correctedBy: 'トレーナー',
        ai: { P: 50, F: 30, C: 200 },
        current: { P: 100, F: 60, C: 400 }, // 2.0 倍
      })
    );
    const result = computeCalibrationSuggestion(records);
    expect(result.suggestion.P).toBe(CALIBRATION_CLIP_MAX);
    expect(result.suggestion.F).toBe(CALIBRATION_CLIP_MAX);
    expect(result.suggestion.C).toBe(CALIBRATION_CLIP_MAX);

    // 逆方向: ratio=0.3 を50件
    const recordsLow = Array.from({ length: 50 }, () =>
      record({
        hasCorrection: true,
        correctedBy: 'トレーナー',
        ai: { P: 100, F: 60, C: 400 },
        current: { P: 30, F: 18, C: 120 }, // 0.3 倍
      })
    );
    const resultLow = computeCalibrationSuggestion(recordsLow);
    expect(resultLow.suggestion.P).toBe(CALIBRATION_CLIP_MIN);
  });

  it('AI 推定値が 0 の P は分母 0 でスキップ（NaN 防止）', () => {
    const records = [
      ...Array.from({ length: 25 }, () =>
        record({
          hasCorrection: true,
          correctedBy: 'トレーナー',
          ai: { P: 0, F: 30, C: 200 },
          current: { P: 0, F: 30, C: 200 },
        })
      ),
      ...Array.from({ length: 25 }, () =>
        record({
          hasCorrection: true,
          correctedBy: 'トレーナー',
          ai: { P: 50, F: 30, C: 200 },
          current: { P: 50, F: 30, C: 200 },
        })
      ),
    ];
    const result = computeCalibrationSuggestion(records);
    // P は分母0 が25件スキップされ、残り25件で集計
    // sampleSize は ratiosP.length で判定するため 25 < 30 で updated=false になる
    expect(Number.isFinite(result.suggestion.P)).toBe(true);
    expect(result.suggestion.P).toBeGreaterThanOrEqual(0.7);
  });

  it('上下 5% トリムで外れ値が除外される', () => {
    // 50件のうち 1件だけ極端な ratio=10
    const records = [
      record({
        hasCorrection: true,
        correctedBy: 'トレーナー',
        ai: { P: 10, F: 10, C: 10 },
        current: { P: 100, F: 100, C: 100 },
      }),
      ...Array.from({ length: 49 }, () =>
        record({
          hasCorrection: true,
          correctedBy: 'トレーナー',
          ai: { P: 100, F: 100, C: 100 },
          current: { P: 100, F: 100, C: 100 },
        })
      ),
    ];
    const result = computeCalibrationSuggestion(records);
    // 5% トリム = 上下 floor(50*0.05)=2 件カット → 外れ値 1件は排除される
    // 全体は ratio=1.0 中心 + 1件の 10 → トリム後は 1.0 周辺
    expect(result.suggestion.P).toBeCloseTo(1.0, 1);
  });

  it('minSamples オプションで閾値を上書きできる', () => {
    const records = Array.from({ length: 10 }, () => record({ hasCorrection: false }));
    const lowThresh = computeCalibrationSuggestion(records, { minSamples: 5 });
    expect(lowThresh.updated).toBe(true);
    const highThresh = computeCalibrationSuggestion(records, { minSamples: 100 });
    expect(highThresh.updated).toBe(false);
  });
});
