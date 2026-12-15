import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { TinaSelfMemPersona } from '../src/cortico-bot.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'selfmem-prompt-reload-'));
}

function makeFakeMem() {
  return {
    async readSelfRaw() {
      return '# Canvas\ninitial canvas\n';
    },
    async stats() {
      return { recentPulse: [] };
    },
    async getSystemBlock() {
      return { text: '# Canvas\ninitial canvas\n', headCommit: 'abc123', bodyRevision: 'rev1' };
    },
    async appendSources() {
      return { added: 0 };
    },
    async status() {
      return {};
    },
    async close() {},
  };
}

test('writePromptDoc(selfMem.seed) updates prefixWindowKey and systemSegments on both direct and Object.create-wrapped personas', async () => {
  const dir = makeTempDir();
  try {
    mkdirSync(join(dir, 'prompts'), { recursive: true });
    mkdirSync(join(dir, 'data'), { recursive: true });
    const oldSeed = '# Seed v1\nold seed content\n';
    const newSeed = '# Seed v2\nupdated seed content\n';
    writeFileSync(join(dir, 'prompts', 'SEED.md'), oldSeed, 'utf8');

    const loaded = {
      rootDir: dir,
      dataDir: join(dir, 'data'),
      config: {
        selfMem: {
          agentId: 'test-worker-carbon',
          seedFile: 'prompts/SEED.md',
          rounds: { soft: 24, hard: 30 },
        },
      },
    };

    const origPersona = new TinaSelfMemPersona(loaded, [], { mem: makeFakeMem() });

    // Simulate worker-persona.mjs wrapWorkerPersona() shallow clone via Object.create
    const wrappedPersona = Object.create(
      Object.getPrototypeOf(origPersona),
      Object.getOwnPropertyDescriptors(origPersona),
    );

    let reloadCount = 0;
    let lastCommittedSystem = null;
    const fakeCore = {
      session: { sourceSessionId: 'main', records: [] },
      loop: {
        async reloadSystemPrefix() {
          reloadCount += 1;
          const segs = await wrappedPersona.systemSegments({});
          lastCommittedSystem = segs;
        },
      },
    };

    await origPersona.start({ core: fakeCore });

    // Initial build via wrappedPersona (as Cortico loop does)
    const initialSegs = await wrappedPersona.systemSegments({});
    const initialSeedSeg = initialSegs.find((s) => s.sourceKey === 'selfMem.seed');
    assert.equal(initialSeedSeg?.text, oldSeed);
    assert.equal(wrappedPersona.prefixWindowKey(), 'main:0');

    // WebUI promptPanel holds origPersona and invokes writePromptDoc
    const docs = await origPersona.promptDocs();
    const seedDoc = docs.find((d) => d.key === 'selfMem.seed');
    assert.ok(seedDoc);

    await origPersona.writePromptDoc('selfMem.seed', newSeed, seedDoc.revision);
    // Allow microtask for reloadSystemPrefix
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(reloadCount, 1);
    assert.equal(wrappedPersona.prefixWindowKey(), 'main:0:r1');
    const reloadedSeedSeg = lastCommittedSystem?.find((s) => s.sourceKey === 'selfMem.seed');
    assert.equal(reloadedSeedSeg?.text, newSeed);

    // Subsequent clearSession / systemSegments on wrappedPersona also sees new seed
    const afterClearSegs = await wrappedPersona.systemSegments({});
    assert.equal(afterClearSegs.find((s) => s.sourceKey === 'selfMem.seed')?.text, newSeed);

    await origPersona.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
