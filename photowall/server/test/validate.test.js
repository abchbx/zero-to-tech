'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  validateText,
  validateTitle,
  sniffImageMime,
  sanitizeOrigName,
  ValidationError,
} = require('../src/validate');

test('validateText: 必填非空', () => {
  assert.throws(() => validateText(undefined, 500), ValidationError);
  assert.throws(() => validateText('   ', 500), /不能为空/);
  assert.equal(validateText('  hello  ', 500), 'hello');
});

test('validateText: 超长 400', () => {
  assert.throws(() => validateText('a'.repeat(501), 500), ValidationError);
  assert.equal(validateText('a'.repeat(500), 500).length, 500);
});

test('validateTitle: 选填归一 null', () => {
  assert.equal(validateTitle(undefined, 100), null);
  assert.equal(validateTitle('   ', 100), null);
  assert.equal(validateTitle(' 标题 ', 100), '标题');
  assert.throws(() => validateTitle('t'.repeat(101), 100), ValidationError);
});

test('sniffImageMime: 白名单魔数', () => {
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x00, 0x00, 0, 0, 0, 0, 0, 0])), 'image/jpeg');
  assert.equal(
    sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])),
    'image/png',
  );
  assert.equal(sniffImageMime(Buffer.from('GIF89a....', 'latin1')), 'image/gif');
  assert.equal(sniffImageMime(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8X', 'latin1')), 'image/webp');
  assert.equal(sniffImageMime(Buffer.from('\0\0\0\x18ftypAVIF', 'latin1')), 'image/avif');
});

test('sniffImageMime: 伪装扩展名的非图片拒绝', () => {
  assert.equal(sniffImageMime(Buffer.from('<?php echo 1; ?>', 'latin1')), null);
  assert.equal(sniffImageMime(Buffer.from('<html>not an image', 'latin1')), null);
  assert.equal(sniffImageMime(Buffer.alloc(4)), null); // 太短
  assert.equal(sniffImageMime(Buffer.from('RIFF\x00\x00\x00\x00WAVE', 'latin1')), null); // RIFF 但非 WEBP
});

test('sanitizeOrigName: 路径穿越与控制字符剥离', () => {
  assert.equal(sanitizeOrigName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeOrigName('C:\\temp\\..\\evil.exe'), 'evil.exe');
  assert.equal(sanitizeOrigName('a\u0000b\u0007c'), 'abc');
  assert.equal(sanitizeOrigName('  trim me  '), 'trim me');
  assert.equal(sanitizeOrigName(''), null);
  assert.equal(sanitizeOrigName(undefined), null);
  const long = 'x'.repeat(300);
  assert.ok(sanitizeOrigName(long).length <= 201);
});
