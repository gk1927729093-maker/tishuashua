-- 作答日期复用 web_answer_day，仅按日期和账号去重，不检索作答正文。
CREATE INDEX IF NOT EXISTS web_registration_day ON cloud_accounts(created);
CREATE INDEX IF NOT EXISTS web_invite_issued ON cloud_invite_log(issued,issuer);
CREATE INDEX IF NOT EXISTS web_invite_children ON cloud_invite_log(issuer,recipient) WHERE status='used';
