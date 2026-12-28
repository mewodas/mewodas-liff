-- Notion の代わりにデータを持つ表（2026-12-28 Notion→Neon 移行）
-- space: 'production' / 'staging'。同じ DB を共用しているため全表・全クエリで必ず絞る。
CREATE TABLE IF NOT EXISTS nx_databases (
  space text NOT NULL,
  id text NOT NULL,                      -- ハイフン無し32桁
  title text NOT NULL DEFAULT '',
  parent_id text,
  props jsonb NOT NULL,                  -- { 列名: { id, type, options? } }
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space, id)
);
CREATE TABLE IF NOT EXISTS nx_pages (
  space text NOT NULL,
  id text NOT NULL,
  db_id text,                            -- 個人シートなど DB に属さないページは NULL
  parent_id text,
  props jsonb NOT NULL DEFAULT '{}',     -- 値だけの小さな形（lib/store/shape.ts）
  uid text,                              -- LINE_UserID / LINEユーザーID（絞り込み用）
  icon jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz NOT NULL DEFAULT now(),
  archived boolean NOT NULL DEFAULT false,
  PRIMARY KEY (space, id)
);
CREATE INDEX IF NOT EXISTS idx_nx_pages_db ON nx_pages (space, db_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nx_pages_uid ON nx_pages (space, db_id, uid);
CREATE TABLE IF NOT EXISTS nx_blocks (
  space text NOT NULL,
  id text NOT NULL,
  parent_id text NOT NULL,
  pos double precision NOT NULL,
  type text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz NOT NULL DEFAULT now(),
  archived boolean NOT NULL DEFAULT false,
  PRIMARY KEY (space, id)
);
CREATE INDEX IF NOT EXISTS idx_nx_blocks_parent ON nx_blocks (space, parent_id, pos);
-- Notion（控え）へ順番どおりに送る待ち行列
CREATE TABLE IF NOT EXISTS nx_outbox (
  id bigserial PRIMARY KEY,
  space text NOT NULL,
  method text NOT NULL,
  path text NOT NULL,
  body jsonb,
  ids jsonb,                             -- 新規作成したものの DB 側 id（[{id, children}]）
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz,
  tries int NOT NULL DEFAULT 0,
  error text
);
CREATE INDEX IF NOT EXISTS idx_nx_outbox_pending ON nx_outbox (space, id) WHERE done_at IS NULL;
-- DB 側で作った id と Notion 側の id の対応
CREATE TABLE IF NOT EXISTS nx_idmap (
  space text NOT NULL,
  local_id text NOT NULL,
  notion_id text NOT NULL,
  PRIMARY KEY (space, local_id)
);
CREATE TABLE IF NOT EXISTS nx_lease (space text PRIMARY KEY, until timestamptz NOT NULL);
