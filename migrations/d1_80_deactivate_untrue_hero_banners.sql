-- d1_80_deactivate_untrue_hero_banners.sql
-- Commercial launch audit 2026-12-03 (Zero-Mock, Korean 표시광고법). The three
-- launch-seed HOME_HERO banners advertise things the platform does not do:
--   bnr_001 "2026 글로벌 메가 쇼핑 페스티벌" / MEGA SALE — no such event exists;
--           its link (/channel/lightning-deals) has no running campaign.
--   bnr_002 "판매자별 무료배송 혜택" + "30일 판매가 인하 차액 적립" — the
--           price-protection program was removed (owner decision 2026-11-17)
--           and blanket free-shipping copy is forbidden (decision 19).
--   bnr_003 "가입 즉시 10,000원 적립금 지급" — signup grants nothing (the
--           credit needs email verification, and email delivery is not
--           integrated); its image URL also answers 404.
-- Same fix as migrations/ops/2026-11-27_banner_truth.sql, now through the
-- audited migrate workflow. Rows are kept (no delete): an operator can rewrite
-- the copy in 관리자 > 마케팅 > 배너 and switch a banner back on.
-- Only rows still carrying the seeded copy are touched, so a banner an
-- operator already rewrote is left alone.
-- Rollback: UPDATE banners SET is_active = 1 WHERE id IN ('bnr_001','bnr_002','bnr_003');

UPDATE banners SET is_active = 0
WHERE is_active = 1 AND (
     (id = 'bnr_001' AND title = '2026 글로벌 메가 쇼핑 페스티벌')
  OR (id = 'bnr_002' AND title = '판매자별 무료배송 혜택')
  OR (id = 'bnr_003' AND title = '신규회원 10,000원 웰컴 적립금')
);

INSERT OR IGNORE INTO schema_migrations (version, applied_at)
VALUES ('d1_80_deactivate_untrue_hero_banners.sql', CURRENT_TIMESTAMP);
