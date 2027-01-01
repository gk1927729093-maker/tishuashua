-- 草稿独立于云题库。保存时即使原库已公开，也只有站主本人能看到改动。
CREATE TABLE IF NOT EXISTS web_studio_drafts(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account INTEGER NOT NULL REFERENCES cloud_accounts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL DEFAULT 1,
    bank INTEGER REFERENCES cloud_banks(id) ON DELETE SET NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    color TEXT NOT NULL,
    sheet TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    count INTEGER NOT NULL,
    errors INTEGER NOT NULL,
    warnings INTEGER NOT NULL,
    updated INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    removed INTEGER
);
CREATE INDEX IF NOT EXISTS web_studio_account ON web_studio_drafts(account,removed,updated DESC);

-- 只为站主的题库保留短期版本。删除云库会级联移除对应的历史。
CREATE TABLE IF NOT EXISTS web_studio_history(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bank INTEGER NOT NULL REFERENCES cloud_banks(id) ON DELETE CASCADE,
    account INTEGER NOT NULL REFERENCES cloud_accounts(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    name TEXT NOT NULL, description TEXT NOT NULL, color TEXT NOT NULL,
    count INTEGER NOT NULL, bytes INTEGER NOT NULL, payload TEXT NOT NULL,
    lineage TEXT NOT NULL, published INTEGER NOT NULL,
    saved INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    UNIQUE(bank,revision)
);
CREATE INDEX IF NOT EXISTS web_studio_history_owner ON web_studio_history(account,id DESC);

-- 站主修改公开题库时兼顾 App 的纠错审核。私有库只在工作台明确发布时备份。
CREATE TRIGGER IF NOT EXISTS web_studio_before_update
BEFORE UPDATE OF payload ON cloud_banks
WHEN OLD.published_at IS NOT NULL AND OLD.payload<>NEW.payload
AND EXISTS (SELECT 1 FROM cloud_accounts a WHERE a.id=OLD.account_id AND a.role='owner')
BEGIN
    INSERT OR IGNORE INTO web_studio_history(bank,account,revision,name,description,color,count,bytes,payload,lineage,published)
    SELECT OLD.id,OLD.account_id,OLD.revision,OLD.name,OLD.description,OLD.color,OLD.question_count,
           OLD.size,OLD.payload,r.lineage,1 FROM bank_releases r WHERE r.remote_id=OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS web_studio_prune AFTER INSERT ON web_studio_history
BEGIN
    DELETE FROM web_studio_history WHERE bank=NEW.bank AND id NOT IN
        (SELECT id FROM web_studio_history WHERE bank=NEW.bank ORDER BY id DESC LIMIT 5);
    DELETE FROM web_studio_history WHERE account=NEW.account AND id IN
        (SELECT id FROM (SELECT id,sum(bytes+length(lineage)) OVER (ORDER BY id DESC) AS total
                        FROM web_studio_history WHERE account=NEW.account) WHERE total>104857600);
END;
