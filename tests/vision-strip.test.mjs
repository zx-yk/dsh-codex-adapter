// stripImages decides what the model actually sees. The old implementation
// asked "does this message contain ANY transcript?" and then dropped EVERY
// image block: a message with two pictures where only one had been transcribed
// lost the other one with no placeholder, so the model silently never saw it.
// The per-image rule is pinned here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { stripImages } from '../src/vision-route.mjs';

const img = (name) => ({ type: 'image', attachment: { name, mediaType: 'image/png' } });
const transcript = (name) => ({ type: 'text', text: '[Image "' + name + '" transcribed by the vision bridge]\nstuff' });
const untranscribedNotice = (text) => text.startsWith('[image not transcribed') || text.startsWith('[图片未转写');

test('a transcribed image is dropped, its transcript stays', () => {
  const out = stripImages([img('a.png'), transcript('a.png'), { type: 'text', text: 'question' }]);
  assert.equal(out.some((b) => b.type === 'image'), false, 'image must not reach the model');
  assert.ok(out.some((b) => b.text?.startsWith('[Image "a.png"')), 'transcript survives');
});

test('an untranscribed image becomes a visible notice, never a silent drop', () => {
  const out = stripImages([img('b.png')]);
  assert.equal(out.some((b) => b.type === 'image'), false);
  assert.equal(out.length, 1);
  assert.ok(untranscribedNotice(out[0].text), 'a placeholder must tell the model it cannot see the image: ' + out[0].text);
});

test('two images, one transcribed: the other keeps a notice (the regression)', () => {
  const out = stripImages([img('a.png'), transcript('a.png'), img('b.png')]);
  assert.equal(out.some((b) => b.type === 'image'), false);
  assert.ok(out.some((b) => b.text?.startsWith('[Image "a.png"')), 'the transcribed one keeps its transcript');
  const notices = out.filter((b) => typeof b.text === 'string' && untranscribedNotice(b.text));
  assert.equal(notices.length, 1, 'exactly one notice for the untranscribed image, got: ' + JSON.stringify(out));
});

test('a transcript belongs to the image directly before it, not to a later one', () => {
  // transcript(a) precedes b, so b is NOT transcribed even though a transcript exists.
  const out = stripImages([img('a.png'), transcript('a.png'), img('b.png')]);
  assert.equal(out.filter((b) => untranscribedNotice(b.text ?? '')).length, 1);
});

test('vision disabled replaces every image with a disabled notice', () => {
  const out = stripImages([img('a.png'), transcript('a.png'), img('b.png')], false);
  assert.equal(out.some((b) => b.type === 'image'), false);
  assert.equal(out.filter((b) => b.text?.includes('disabled') || b.text?.includes('已关闭')).length, 2);
});

test('content without images is returned untouched', () => {
  const content = [{ type: 'text', text: 'plain' }];
  assert.equal(stripImages(content), content);
});

test('non-array content is passed through', () => {
  assert.equal(stripImages('not-an-array'), 'not-an-array');
  assert.equal(stripImages(undefined), undefined);
});
