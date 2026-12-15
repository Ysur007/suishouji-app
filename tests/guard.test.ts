import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  assertAiUrlAllowed,
  AuthRateLimiter,
  isAllowedOrigin,
  isPrivateIp,
  validateAiBaseUrl,
} from '../server/guard.js';

describe('AuthRateLimiter', () => {
  test('连续失败 5 次后锁定，退避递增，成功清零', () => {
    const limiter = new AuthRateLimiter();
    const key = '1.2.3.4|alice';
    const t0 = 1_000_000;
    for (let i = 0; i < 4; i += 1) {
      assert.equal(limiter.recordFailure(key, t0).locked, false);
      assert.equal(limiter.check(key, t0).allowed, true);
    }
    const fifth = limiter.recordFailure(key, t0);
    assert.equal(fifth.locked, true);
    assert.equal(fifth.retryAfterSec, 30);
    assert.equal(limiter.check(key, t0 + 1000).allowed, false);
    assert.equal(limiter.check(key, t0 + 31_000).allowed, true);

    // 锁定期过后再失败，锁定时间翻倍
    const sixth = limiter.recordFailure(key, t0 + 31_000);
    assert.equal(sixth.retryAfterSec, 60);

    limiter.recordSuccess(key);
    assert.equal(limiter.check(key, t0 + 31_000).allowed, true);
    assert.equal(limiter.recordFailure(key, t0 + 31_000).locked, false);
  });

  test('不同 IP+账号互不影响', () => {
    const limiter = new AuthRateLimiter();
    for (let i = 0; i < 5; i += 1) limiter.recordFailure('1.1.1.1|alice', 0);
    assert.equal(limiter.check('1.1.1.1|alice', 0).allowed, false);
    assert.equal(limiter.check('2.2.2.2|alice', 0).allowed, true);
    assert.equal(limiter.check('1.1.1.1|bob', 0).allowed, true);
  });
});

describe('isAllowedOrigin', () => {
  test('同源、移动端壳、本地开发放行，其余拒绝', () => {
    assert.equal(isAllowedOrigin(undefined, 'example.com'), true);
    assert.equal(isAllowedOrigin('https://notes.example.com', 'notes.example.com'), true);
    assert.equal(isAllowedOrigin('https://localhost', 'notes.example.com'), true);
    assert.equal(isAllowedOrigin('capacitor://localhost', 'notes.example.com'), true);
    assert.equal(isAllowedOrigin('http://localhost:5173', 'localhost:8787'), true);
    assert.equal(isAllowedOrigin('http://127.0.0.1:5173', 'localhost:8787'), true);
    assert.equal(isAllowedOrigin('https://evil.example.com', 'notes.example.com'), false);
    assert.equal(isAllowedOrigin('https://notes.example.com.evil.com', 'notes.example.com'), false);
    assert.equal(isAllowedOrigin('not a url', 'notes.example.com'), false);
  });
});

describe('isPrivateIp', () => {
  test('私有/环回/链路本地/保留网段', () => {
    for (const ip of [
      '127.0.0.1', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1',
      '169.254.169.254', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1',
      'fd00::1', 'fc12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
    ]) {
      assert.equal(isPrivateIp(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '192.169.0.1', '2606:4700:4700::1111']) {
      assert.equal(isPrivateIp(ip), false, ip);
    }
  });
});

describe('validateAiBaseUrl', () => {
  test('拒绝内网与非法地址', () => {
    const bad = [
      'http://127.0.0.1:11434/v1',
      'http://localhost:11434/v1',
      'http://192.168.1.10/v1',
      'http://169.254.169.254/latest/meta-data',
      'https://router.local/v1',
      'https://nas.internal/v1',
      'http://intranet/v1',
      'ftp://api.openai.com/v1',
      'https://user:pass@api.openai.com/v1',
      'not-a-url',
      'http://[::1]:8080/v1',
      'http://10.1.2.3/v1',
    ];
    for (const url of bad) {
      assert.throws(() => validateAiBaseUrl(url, false), undefined, url);
    }
  });

  test('放行公网地址；allowPrivate 时放行本地模型地址', () => {
    assert.equal(validateAiBaseUrl('https://api.openai.com/v1', false).hostname, 'api.openai.com');
    assert.equal(validateAiBaseUrl('https://8.8.8.8/v1', false).hostname, '8.8.8.8');
    assert.equal(validateAiBaseUrl('http://127.0.0.1:11434/v1', true).hostname, '127.0.0.1');
    assert.equal(validateAiBaseUrl('http://localhost:11434/v1', true).hostname, 'localhost');
    // allowPrivate 也不放行非 http 协议
    assert.throws(() => validateAiBaseUrl('ftp://127.0.0.1/v1', true));
  });

  test('assertAiUrlAllowed 对字面量 IP 不走 DNS 也能判定', async () => {
    await assert.rejects(() => assertAiUrlAllowed('http://169.254.169.254/', false));
    const ok = await assertAiUrlAllowed('https://8.8.8.8/v1', false);
    assert.equal(ok.hostname, '8.8.8.8');
  });
});
