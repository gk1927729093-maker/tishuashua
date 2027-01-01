-- 独立登录密钥关联 App 已有的设备名额，不给浏览器签发 App 令牌。
CREATE TABLE IF NOT EXISTS web_sessions(
    device INTEGER PRIMARY KEY REFERENCES cloud_devices(id) ON DELETE CASCADE,
    token_hash BLOB NOT NULL UNIQUE,
    seen INTEGER NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS web_blocked(
    account INTEGER PRIMARY KEY REFERENCES cloud_accounts(id) ON DELETE CASCADE,
    since INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);
CREATE TABLE IF NOT EXISTS web_recovery(
    account INTEGER PRIMARY KEY REFERENCES cloud_accounts(id) ON DELETE CASCADE,
    code_hash BLOB NOT NULL UNIQUE, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS web_audit(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor INTEGER REFERENCES cloud_accounts(id) ON DELETE SET NULL,
    action TEXT NOT NULL, target INTEGER NOT NULL, summary TEXT NOT NULL DEFAULT '',
    created INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);
CREATE INDEX IF NOT EXISTS web_audit_created ON web_audit(created);
CREATE INDEX IF NOT EXISTS web_audit_actor ON web_audit(actor,id DESC);
CREATE TABLE IF NOT EXISTS web_featured(
    bank INTEGER PRIMARY KEY REFERENCES cloud_banks(id) ON DELETE CASCADE,
    placed INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS web_feature_clear AFTER UPDATE OF published_at ON cloud_banks
WHEN NEW.published_at IS NULL BEGIN
    DELETE FROM web_featured WHERE bank=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS web_revalidate AFTER UPDATE OF role,password_hash ON cloud_accounts
WHEN OLD.role<>NEW.role OR OLD.password_hash<>NEW.password_hash BEGIN
    DELETE FROM cloud_devices WHERE account_id=NEW.id AND id IN (SELECT device FROM web_sessions);
    DELETE FROM web_recovery WHERE account=NEW.id;
END;
CREATE INDEX IF NOT EXISTS web_answer_day ON cloud_study(substr(json_extract(data,'$.date'),1,10),account)
    WHERE kind='answer';
CREATE INDEX IF NOT EXISTS web_answers_by_user ON cloud_study(account) WHERE kind='answer';
