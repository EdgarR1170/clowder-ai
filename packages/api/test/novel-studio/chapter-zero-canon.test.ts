import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { chapterStateDeltaSchema, narrativeGraphSchema } from '@cat-cafe/shared';
import { applyCommittedChapterDelta } from '../../src/domains/novel-studio/canon/invariant-checker.js';
import { NovelProjectStore } from '../../src/domains/novel-studio/coordinator/novel-project-store.js';

const roots: string[] = [];

function freshStore() {
  const root = mkdtempSync(join(tmpdir(), 'novel-canon-'));
  roots.push(root);
  const store = new NovelProjectStore(root);
  const bundle = store.createProject({ title: '章节零回归' });
  return { store, bundle };
}

function preChapterDelta() {
  return chapterStateDeltaSchema.parse({
    newCharacters: [],
    characterUpdates: [],
    locationUpdates: [],
    newFacts: [],
    plantedForeshadowings: [{ id: 'hook-a', clue: '监控死角的三名霸凌女生会报复', plantedChapter: 1 }],
    resolvedForeshadowingIds: [],
    mechanicsStatChanges: [],
  });
}

describe('novel-studio: pre-chapter-1 canon stays schema-valid', () => {
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  it('clamps a Step-3 delta plantedChapter 0 to chapter 1', () => {
    const { bundle } = freshStore();
    const applied = applyCommittedChapterDelta({
      chapterNo: 0,
      graph: bundle.canon,
      mechanics: bundle.mechanics,
      delta: preChapterDelta(),
    });
    const parsed = narrativeGraphSchema.parse(applied.nextGraph);
    assert.equal(parsed.foreshadowings.length, 1);
    assert.equal(parsed.foreshadowings[0]?.plantedChapter, 1);
  });

  it('refuses to persist a graph that cannot be parsed back', () => {
    const { store, bundle } = freshStore();
    const broken = {
      ...bundle.canon,
      foreshadowings: [{ id: 'x', clue: 'bad', plantedChapter: 0 }],
    } as unknown as typeof bundle.canon;
    assert.throws(() => store.saveBundle(bundle.project, broken));
  });
});
