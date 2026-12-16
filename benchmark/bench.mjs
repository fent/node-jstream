import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withCodSpeed } from '@codspeed/tinybench-plugin';
import { Bench } from 'tinybench';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JStream = require(path.resolve(__dirname, '..'));

// Build realistic JSON fixtures once outside the benchmark loops.
const makeItem = (i) => ({
  id: i,
  name: `item-${i}`,
  active: i % 2 === 0,
  score: i * 1.5,
  tagPrimary: `tag-${i % 10}`,
  tagSecondary: `cat-${i % 5}`,
  meta: {
    created: '2026-01-01T00:00:00Z',
    author: `user-${i % 20}`,
    flags: [1, 2, 3, 4],
  },
  payload: {
    title: `Record number ${i}`,
    count: i * 3,
    nested: { a: i, b: i + 1, c: `val-${i}` },
  },
});

const items = Array.from({ length: 200 }, (_, i) => makeItem(i));
const rootArrayJson = JSON.stringify(items);
const wrappedJson = JSON.stringify({
  version: 2,
  total: items.length,
  items,
  footer: { next: null, elapsed: 12 },
});

const CHUNK_SIZE = 4096;
const chunks = [];
for (let i = 0; i < wrappedJson.length; i += CHUNK_SIZE) {
  chunks.push(wrappedJson.slice(i, i + CHUNK_SIZE));
}

const parseAll = (input, streamPath) => {
  const jstream = new JStream(streamPath);
  let count = 0;
  jstream.on('data', () => {
    count++;
  });
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) {
      jstream.write(input[i]);
    }
  } else {
    jstream.write(input);
  }
  jstream.end();
  return count;
};

const useCodSpeed = process.argv.includes('--codspeed');
const bench = useCodSpeed
  ? withCodSpeed(new Bench())
  : new Bench({ time: 200 });

bench.add('root array (200 objects)', () => parseAll(rootArrayJson));

bench.add('path: ["items", true] (200 objects)', () =>
  parseAll(wrappedJson, ['items', true]),
);

bench.add('path: ["items", true, "id"] (primitives)', () =>
  parseAll(wrappedJson, ['items', true, 'id']),
);

bench.add('path: selective fn (10% match)', () =>
  parseAll(wrappedJson, ['items', (k) => Number(k) % 10 === 0]),
);

bench.add('path: regex key (/^tag/)', () =>
  parseAll(wrappedJson, ['items', true, /^tag/]),
);

bench.add('chunked 4KB: ["items", true]', () =>
  parseAll(chunks, ['items', true]),
);

bench.runSync();
console.table(bench.table());
