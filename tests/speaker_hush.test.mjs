import assert from 'node:assert/strict';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

const load = loader();
const { getSpeakerHushSpec, usesVolumeOnlyHush } = load('../src/miio/speaker-hush.ts');

test('TrackFerry MIoT hush model map keeps the model-specific pause actions', () => {
  for (const model of ['OH2P', 'OH2', 'L05B', 'L05C', 'L15A', 'L16A', 'L17A']) {
    assert.deepEqual(getSpeakerHushSpec(model), {
      muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 3,
    }, model);
  }
  for (const model of ['LX04', 'LX05', 'LX5A', 'L04M', 'L06A']) {
    assert.deepEqual(getSpeakerHushSpec(model), {
      muteSiid: 2, mutePiid: 2, pauseSiid: 3, pauseAiid: 2,
    }, model);
  }
  assert.deepEqual(getSpeakerHushSpec('X08A'), {
    muteSiid: 2, mutePiid: 2, pauseSiid: 4, pauseAiid: 2,
  });
  for (const model of ['S12', 'S12A', 'LX01', 'L7A']) {
    assert.deepEqual(getSpeakerHushSpec(model), {
      muteSiid: 2, mutePiid: 2, pauseSiid: 4, pauseAiid: 1,
    }, model);
  }
});

test('LX06 and unknown models use volume-only hush', () => {
  assert.equal(getSpeakerHushSpec('LX06'), null);
  assert.equal(usesVolumeOnlyHush('LX06'), true);
  assert.equal(getSpeakerHushSpec('unknown-model'), null);
  assert.equal(usesVolumeOnlyHush('unknown-model'), true);
  assert.equal(usesVolumeOnlyHush('s12'), false);
  assert.equal(usesVolumeOnlyHush('s12a'), false);
});
