// stripImages decides what the model actually sees. The old implementation
// asked "does this message contain ANY transcript?" and then dropped EVERY
// image block: a message with two pictures where only one had been transcribed
// lost the other one with no placeholder, so the model silently never saw it.
// The per-image rule is pinned here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { stripImages, installVisionRoute } from '../src/vision-route.mjs';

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

test('listModels returns [] when vision_provider is off and resumes when re-enabled', async () => {
  let registered = null;
  let delegateListCalls = 0;
  const ctx = {
    llm: {
      registerAdapter(providers, adapter) {
        registered = { providers, adapter };
        return () => {};
      },
      async listModels(provider) {
        delegateListCalls++;
        assert.equal(provider, 'deepseek-official');
        return [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', inputModalities: ['text'] }];
      },
      async resolveModelInfo(provider, model) {
        assert.equal(provider, 'deepseek-official');
        return { id: model, name: 'DeepSeek-V4.1-Flash', inputModalities: ['text'] };
      },
      async *stream(options) {
        yield options;
      },
    },
    on() { return () => {}; },
    logger: { info() {} },
  };
  let cfg = { vision_provider: 'off' };
  const dispose = installVisionRoute(ctx, () => cfg);
  try {
    assert.deepEqual(registered.providers, ['deepseek-vision']);
    // Hidden in model selector while vision_provider === 'off'
    assert.deepEqual(await registered.adapter.listModels('deepseek-vision'), []);
    assert.equal(delegateListCalls, 0);

    // Existing sessions referencing deepseek-vision still resolve and stream with disabled notice
    const resolved = await registered.adapter.resolveModel('deepseek-vision', 'deepseek-v4.1-flash');
    assert.equal(resolved.provider, 'deepseek-vision');
    const chunks = [];
    for await (const chunk of registered.adapter.stream({
      provider: 'deepseek-vision',
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: [img('a.png')] }],
    })) {
      chunks.push(chunk);
    }
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].provider, 'deepseek-official');
    assert.equal(chunks[0].messages[0].content.some((b) => b.type === 'image'), false);

    // Live re-enable restores model cards without restart
    cfg = { vision_provider: 'codex' };
    const listed = await registered.adapter.listModels('deepseek-vision');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].provider, 'deepseek-vision');
    assert.equal(listed[0].name, 'DeepSeek-V4.1-Flash ◉');
    assert.deepEqual(listed[0].inputModalities, ['text', 'image']);
  } finally {
    dispose();
  }
});
