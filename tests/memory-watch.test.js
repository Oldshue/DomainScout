'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { containerMemory, memoryLine } = require('../server/memory-watch');

test('memory watch reads the container accounting and speaks only when use is high, naming the processes', () => {
  const files = { '/sys/fs/cgroup/memory.stat': 'anon 7516192768\nfile 1073741824\n', '/sys/fs/cgroup/memory.max': '10737418240\n' };
  const reading = containerMemory(file => { if (!(file in files)) throw new Error('missing'); return files[file]; });
  assert.deepEqual(reading, { limit: 10737418240, anon: 7516192768, file: 1073741824 });
  const line = memoryLine(reading, [{ pid: 7, mib: 3000, command: 'node reader.js' }, { pid: 1, mib: 500, command: 'node index.js' }]);
  assert.equal(line, '[MemoryWatch] 7168 MB in use of 10240 MB (70%): node reader.js [7] 3000 MB; node index.js [1] 500 MB');
  assert.equal(memoryLine({ ...reading, anon: 1073741824 }, []), null, 'quiet while use is low');
  assert.equal(memoryLine(null, []), null, 'quiet where the accounting is not readable');
  assert.equal(containerMemory(() => { throw new Error('missing'); }), null);
});
