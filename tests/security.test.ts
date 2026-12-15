import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CONTENT_SECURITY_POLICY, SECURITY_HEADERS, applySecurityHeaders } from '../server/security.js';

describe('安全响应头', () => {
  it('CSP 覆盖脚本/图片/连接/嵌套等关键指令且不误伤现有功能', () => {
    const directives = Object.fromEntries(
      CONTENT_SECURITY_POLICY.split(';').map((part) => {
        const [name, ...values] = part.trim().split(/\s+/);
        return [name, values];
      }),
    );
    assert.deepEqual(directives['default-src'], ["'self'"]);
    assert.deepEqual(directives['script-src'], ["'self'"]);
    // 旧 base64 图片与 blob 预览
    assert.ok(directives['img-src'].includes('data:'));
    assert.ok(directives['img-src'].includes('blob:'));
    // 同源 API + WebSocket 同步
    assert.ok(directives['connect-src'].includes("'self'"));
    assert.ok(directives['connect-src'].includes('ws:'));
    assert.ok(directives['connect-src'].includes('wss:'));
    assert.deepEqual(directives['object-src'], ["'none'"]);
    assert.deepEqual(directives['frame-ancestors'], ["'none'"]);
    assert.deepEqual(directives['base-uri'], ["'self'"]);
  });

  it('applySecurityHeaders 写齐全部头', () => {
    const written = new Map<string, string>();
    const fakeRes = {
      setHeader: (name: string, value: string) => written.set(name, value),
    };
    applySecurityHeaders(fakeRes as never);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      assert.equal(written.get(name), value, name);
    }
    assert.equal(written.get('x-content-type-options'), 'nosniff');
    assert.equal(written.get('x-frame-options'), 'DENY');
    assert.equal(written.get('referrer-policy'), 'same-origin');
  });
});
