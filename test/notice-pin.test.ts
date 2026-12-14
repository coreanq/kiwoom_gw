import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AGE_TEXT, NOTICE_CHANGED_AT, NOTICE_ITEMS, NOTICE_VERSION, PRIVACY_CONSENT_TEXT } from '../src/notice.ts';

// 고지 문구를 바꾸면 모든 사용자가 다시 동의해야 한다. 운영자의 승인 없이 이 값을 고치지 않는다.
const NOTICE_ITEMS_SHA256 = 'e109034250c070f3afc30e09334d8a9278fcb3627f62249ac199f093aaf7d8cf';

test('the Kiwoom notice text and version are unchanged', () => {
  assert.equal(NOTICE_VERSION, '2026-12-13', 'the notice version changed: every user must consent again; the owner must approve this');
  const hash = createHash('sha256').update(JSON.stringify(NOTICE_ITEMS)).digest('hex');
  assert.equal(
    hash, NOTICE_ITEMS_SHA256,
    'the notice text changed: changing the notice forces every user to consent again and needs the owner\'s approval',
  );
});

test('the notice change time and the age and privacy consent texts are unchanged', () => {
  // 2026-12-13T00:00:00+09:00. 유예 14일이 이 시각부터다
  assert.equal(NOTICE_CHANGED_AT, 1797087600000, 'the notice change time moved: it starts the 14-day grace; the owner must approve this');
  assert.equal(AGE_TEXT, '만 19세 이상입니다.', 'the age consent text changed: the owner must approve this');
  assert.equal(
    PRIVACY_CONSENT_TEXT, '개인정보 수집·이용과 국외 이전(Cloudflare, 미국)에 동의합니다.',
    'the privacy consent text changed: the owner must approve this',
  );
});
