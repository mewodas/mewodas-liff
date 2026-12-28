import { describe, expect, it } from 'vitest';
import {
  InvalidRequest, listOf, matches, packPage, packProps, packSchema, packText, readCursor, sortRows, toPage, toSql, unpackText, packBlockData, unpackBlockData,
  type Row,
} from '@/lib/store/shape';
import { replaceIds } from '@/lib/store/backup';

const schema = packSchema({
  食事メモ: { id: 'title', type: 'title', title: {} },
  LINE_UserID: { rich_text: {} },
  日付: { date: {} },
  カロリー_kcal: { number: {} },
  食事区分: { select: { options: [{ name: '朝食', color: 'orange' }, { name: '昼食', color: 'yellow' }] } },
  公開: { checkbox: {} },
  画像URL: { url: {} },
  作成: { type: 'created_time', created_time: {} },
});
const row = (id: string, props: Row['props'], created = '2026-12-01T00:00:00.000Z'): Row => ({
  id: id.padStart(32, '0'), db_id: 'd'.repeat(32), parent_id: null, props, created_at: created, edited_at: created, archived: false,
});
const A = row('a', { LINE_UserID: 'U1', 日付: '2026-12-27', カロリー_kcal: 500, 食事区分: '昼食', 公開: true });
const B = row('b', { LINE_UserID: 'U1', 日付: '2026-12-28', 食事区分: '朝食' }, '2026-12-02T00:00:00.000Z');
const C = row('c', { LINE_UserID: 'U2' }, '2026-12-03T00:00:00.000Z');

describe('store/shape', () => {
  it('書いた内容が Notion と同じ形で返る・空の列も並ぶ', () => {
    const { set, unset } = packProps({
      食事メモ: { title: [{ text: { content: '昼食 12:00' } }] },
      日付: { date: { start: '2026-12-28' } },
      カロリー_kcal: { number: 0 },
      食事区分: { select: { name: '昼食' } },
      画像URL: { url: null },
    }, schema);
    expect(unset).toEqual(['画像URL']);
    const p = toPage(row('1', set), schema).properties;
    expect(p['食事メモ'].title[0].plain_text).toBe('昼食 12:00');
    expect(p['カロリー_kcal'].number).toBe(0);
    expect(p['食事区分'].select).toMatchObject({ name: '昼食', color: 'yellow' });
    expect(p['画像URL'].url).toBeNull();
    expect(p['公開'].checkbox).toBe(false);
    expect(p['LINE_UserID'].rich_text).toEqual([]);
    expect(packPage(toPage(row('1', set), schema))).toEqual(set);
  });
  it('無い列・型違いは Notion と同じくエラー（保存側の「列が無ければ除いて再試行」が働く文面）', () => {
    expect(() => packProps({ AI推定_kcal: { number: 1 } }, schema)).toThrow('AI推定_kcal is not a property that exists.');
    expect(() => packProps({ 日付: { title: [] } }, schema)).toThrow(InvalidRequest);
    expect(() => packProps({ カロリー_kcal: { number: NaN } }, schema)).toThrow(InvalidRequest);
  });
  it('分割された長文・リンク・装飾を保つ', () => {
    const src = [{ text: { content: 'あ'.repeat(2000) } }, { text: { content: 'い', link: { url: 'https://x.jp/' } }, annotations: { bold: true } }];
    const packed = packText(src);
    expect(packed.t).toHaveLength(2001);
    const back = unpackText(packed);
    expect(back[1]).toMatchObject({ plain_text: 'い', href: 'https://x.jp/', annotations: { bold: true, code: false } });
    expect(packText(back)).toEqual(packed);
    const cells = { cells: [[{ text: { content: '12月28日' } }], []] };
    expect(unpackBlockData(packBlockData(cells)).cells[1]).toEqual([]);
  });
  it('検索', () => {
    const q = (f: unknown) => [A, B, C].filter((r) => matches(r, f, schema)).map((r) => r.id.slice(-1)).join('');
    expect(q({ property: 'LINE_UserID', rich_text: { equals: 'U1' } })).toBe('ab');
    expect(q({ and: [{ property: '日付', date: { on_or_after: '2026-12-28' } }, { property: '日付', date: { on_or_before: '2026-12-28' } }] })).toBe('b');
    expect(q({ or: [{ property: '公開', checkbox: { equals: true } }, { property: 'LINE_UserID', rich_text: { starts_with: 'u2' } }] })).toBe('ac');
    expect(q({ property: '公開', checkbox: { equals: false } })).toBe('bc');
    expect(q({ property: '食事区分', select: { does_not_equal: '朝食' } })).toBe('ac');
    expect(q({ property: '日付', date: { is_empty: true } })).toBe('c');
    expect(() => q({ property: '無い列', rich_text: { equals: '' } })).toThrow(InvalidRequest);
  });
  it('並べ替え: 空は最後・選択肢は定義順・同順位は新しい順', () => {
    const s = (x?: unknown[]) => sortRows([A, B, C], x as never, schema).map((r) => r.id.slice(-1)).join('');
    expect(s()).toBe('cba');
    expect(s([{ property: '日付', direction: 'descending' }])).toBe('bac');
    expect(s([{ property: '日付', direction: 'ascending' }])).toBe('abc');
    expect(s([{ property: '食事区分', direction: 'ascending' }])).toBe('bac');
    expect(s([{ timestamp: 'created_time', direction: 'ascending' }])).toBe('abc');
  });
  it('SQL: 値は必ず引数で渡す・日付は広めで exact にしない', () => {
    const params: unknown[] = ['staging', 'db'];
    const evil = "x' or 1=1 --";
    const w = toSql({ and: [{ property: 'LINE_UserID', rich_text: { equals: evil } }, { property: '日付', date: { equals: '2026-12-28' } }] }, schema, params);
    expect(w.sql).not.toContain(evil);
    expect(w.exact).toBe(false);
    expect(params).toEqual(['staging', 'db', evil, '日付', '2026-12-26', '2026-12-30']);
    expect(toSql({ property: '公開', checkbox: { equals: true } }, schema, []).exact).toBe(true);
  });
  it('ページ送り・控えの id 置き換え', () => {
    const l = listOf([1, 2], 4, true);
    expect(readCursor(l.next_cursor)).toBe(6);
    expect(() => readCursor('###')).toThrow(InvalidRequest);
    const map = new Map([['a'.repeat(32), 'b'.repeat(32)]]);
    expect(replaceIds(`/pages/${'a'.repeat(32)}`, map)).toBe(`/pages/${'b'.repeat(32)}`);
    expect(replaceIds('{"id":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"}', map)).toContain('b'.repeat(32));
  });
});
