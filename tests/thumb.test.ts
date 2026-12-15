import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { Store } from '../server/store.js';
import type { Op } from '../server/types.js';
import { imageHashFor, type ImageRef } from '../src/lib/types.js';

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);
/** 同魔数不同内容，造出不同 hash 的“图片” */
const variantPng = (tag: number) => Buffer.concat([PNG_1PX, Buffer.from([tag])]);
const hashOf = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const hlc = (ts: number) => `${String(ts).padStart(16, '0')}-0000-test-device`;

function memoOp(id: string, entityId: string, ts: number, images: unknown[]): Op {
  return {
    id,
    entityId,
    clientId: 'test-device',
    hlc: hlc(ts),
    entity: 'memo',
    kind: 'put',
    data: { id: entityId, text: '带图', images, folderId: null, pinned: false, createdAt: ts, updatedAt: ts },
  };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suishouji-thumb-test-'));
  const store = new Store(dir);
  const alice = store.register('alice', 'secret1');
  const bob = store.register('bob', 'secret1');
  if (!alice.ok || !bob.ok) throw new Error('register failed');
  return { dir, store, alice: alice.user.id, bob: bob.user.id };
}

function upload(store: Store, userId: string, data: Buffer) {
  const hash = hashOf(data);
  const result = store.putBlob(userId, hash, data);
  assert.equal(result.ok, true);
  return hash;
}

describe('缩略图引用', () => {
  test('imageHashFor：列表挑缩略图、大图挑原图、无缩略图回退原图', () => {
    const full = 'a'.repeat(64);
    const thumb = 'b'.repeat(64);
    const withThumb: ImageRef = {
      blob: full, mime: 'image/jpeg', size: 100,
      thumb: { blob: thumb, mime: 'image/jpeg', size: 10, width: 480, height: 320 },
    };
    assert.equal(imageHashFor(withThumb, 'thumb'), thumb);
    assert.equal(imageHashFor(withThumb, 'full'), full);
    const legacy: ImageRef = { blob: full, mime: 'image/jpeg', size: 100 };
    assert.equal(imageHashFor(legacy, 'thumb'), full);
    assert.equal(imageHashFor('data:image/png;base64,xx', 'thumb'), null);
  });

  test('带缩略图的记录被接受，缩略图随空间授权且进导出', () => {
    const { store, alice, bob } = setup();
    const fullHash = upload(store, alice, variantPng(1));
    const thumbHash = upload(store, alice, variantPng(2));
    const group = store.createGroup(alice, '群');
    assert.equal(group.ok, true);
    if (!group.ok) return;
    assert.equal(store.invite(group.group.id, alice, ['bob']).ok, true);

    const op = memoOp('op1', 'm1', Date.now(), [{
      blob: fullHash, mime: 'image/png', size: variantPng(1).length, width: 1600, height: 1200,
      thumb: { blob: thumbHash, mime: 'image/png', size: variantPng(2).length, width: 480, height: 360 },
    }]);
    op.spaceId = `g:${group.group.id}`;
    const result = store.applyManyDetailed([op], alice);
    assert.equal(result.rejected.length, 0);
    const stored = result.accepted[0].data?.images as ImageRef[];
    assert.equal(stored[0].thumb?.blob, thumbHash);
    // 群成员能读缩略图
    assert.equal('data' in store.readBlob(bob, thumbHash), true);
    // 导出包含原图与缩略图字节
    const exported = store.exportAll(alice, 'alice') as { blobs: Record<string, unknown> };
    assert.ok(exported.blobs[fullHash]);
    assert.ok(exported.blobs[thumbHash]);
  });

  test('猜 hash 引用他人缩略图被丢弃，不拖垮记录也不授权', () => {
    const { store, alice, bob } = setup();
    const aliceThumb = upload(store, alice, variantPng(3));
    const bobFull = upload(store, bob, variantPng(4));
    const op = memoOp('op1', 'm1', Date.now(), [{
      blob: bobFull, mime: 'image/png', size: variantPng(4).length,
      thumb: { blob: aliceThumb, mime: 'image/png', size: variantPng(3).length, width: 480, height: 360 },
    }]);
    const result = store.applyManyDetailed([op], bob);
    assert.equal(result.rejected.length, 0);
    const stored = result.accepted[0].data?.images as ImageRef[];
    assert.equal(stored[0].thumb, undefined);
    assert.equal('error' in store.readBlob(bob, aliceThumb), true);
  });
});

describe('blob 回收 GC', () => {
  const DAY = 86400_000;

  test('被引用保留；未引用先标记，宽限期后才删除', () => {
    const { dir, store, alice } = setup();
    const usedHash = upload(store, alice, variantPng(5));
    const orphanHash = upload(store, alice, variantPng(6));
    store.applyManyDetailed(
      [memoOp('op1', 'm1', Date.now(), [{ blob: usedHash, mime: 'image/png', size: variantPng(5).length }])],
      alice,
    );
    const t0 = Date.now();
    const first = store.gcBlobs({ now: t0 });
    assert.equal(first.deleted, 0);
    assert.equal(first.marked, 1);
    // 宽限期内不删
    assert.equal(store.gcBlobs({ now: t0 + 6 * DAY }).deleted, 0);
    assert.equal(fs.existsSync(path.join(dir, 'blobs', orphanHash)), true);
    // 超过 7 天宽限期删除孤儿，被引用的保留
    const later = store.gcBlobs({ now: t0 + 8 * DAY });
    assert.equal(later.deleted, 1);
    assert.equal(fs.existsSync(path.join(dir, 'blobs', orphanHash)), false);
    assert.equal(fs.existsSync(path.join(dir, 'blobs', usedHash)), true);
    assert.equal('data' in store.readBlob(alice, usedHash), true);
  });

  test('标记后重新被引用会清除宽限期计时', () => {
    const { dir, store, alice } = setup();
    const hash = upload(store, alice, variantPng(7));
    const t0 = Date.now();
    assert.equal(store.gcBlobs({ now: t0 }).marked, 1);
    store.applyManyDetailed(
      [memoOp('op1', 'm1', Date.now(), [{ blob: hash, mime: 'image/png', size: variantPng(7).length }])],
      alice,
    );
    assert.equal(store.gcBlobs({ now: t0 + 30 * DAY }).deleted, 0);
    assert.equal(fs.existsSync(path.join(dir, 'blobs', hash)), true);
  });

  test('手动 GC 只回收自己名下的 blob', () => {
    const { dir, store, alice, bob } = setup();
    const aliceOrphan = upload(store, alice, variantPng(8));
    const bobOrphan = upload(store, bob, variantPng(9));
    const t0 = Date.now();
    store.gcBlobs({ now: t0, ownerId: alice });
    const result = store.gcBlobs({ now: t0 + 8 * DAY, ownerId: alice });
    assert.equal(result.deleted, 1);
    assert.equal(fs.existsSync(path.join(dir, 'blobs', aliceOrphan)), false);
    assert.equal(fs.existsSync(path.join(dir, 'blobs', bobOrphan)), true);
  });

  test('磁盘孤儿文件（无元数据）超过宽限期按 mtime 删除', () => {
    const { dir, store } = setup();
    const orphan = 'c'.repeat(64);
    const file = path.join(dir, 'blobs', orphan);
    fs.writeFileSync(file, variantPng(10));
    const old = new Date(Date.now() - 8 * DAY);
    fs.utimesSync(file, old, old);
    const result = store.gcBlobs({ now: Date.now() });
    assert.equal(result.deleted, 1);
    assert.equal(fs.existsSync(file), false);
  });
});
