import assert from 'node:assert/strict';
import { File as BufferFile } from 'node:buffer';

import { createMetadataChunkAssembler } from '../services/receive/metadataChunkAssembler.ts';
import { splitMetadataJson } from '../services/send/routeHandshake.ts';
import { StreamingFileChunkReader } from '../services/transfer/StreamingFileChunkReader.ts';
import {
  array,
  constant,
  createRng,
  forAll,
  int,
  map,
  oneOf,
  record,
  shuffle,
  string,
} from './runner.ts';

const assembleFile = async (
  source: Uint8Array,
  readBufferSize: number,
  chunkSize: number,
): Promise<Uint8Array> => {
  const reader = new StreamingFileChunkReader(
    new BufferFile([source], 'payload') as unknown as File,
    readBufferSize,
  );
  const bytes: number[] = [];
  let lastOffset = -1;
  for (;;) {
    const { chunk, fileOffset, isLastChunk } = await reader.readNextChunk(chunkSize);
    assert.ok(fileOffset >= lastOffset, 'file offset must be monotonic');
    lastOffset = fileOffset;
    if (chunk) bytes.push(...chunk);
    if (isLastChunk) break;
  }
  return Uint8Array.from(bytes);
};

forAll(
  'chunking: split → assemble is byte identical',
  record({
    size: oneOf(
      constant(0),
      constant(1),
      constant(15),
      constant(16),
      constant(17),
      constant(31),
      constant(32),
      constant(33),
      int(0, 300),
    ),
    readBufferSize: int(1, 64),
    chunkSize: int(1, 64),
  }),
  async ({ size, readBufferSize, chunkSize }) => {
    const source = Uint8Array.from(Array.from({ length: size }, (_, index) => (index * 31 + size) & 0xff));
    const assembled = await assembleFile(source, readBufferSize, chunkSize);
    assert.deepEqual(assembled, source);
  },
);

forAll(
  'chunking: resume from any offset yields the exact suffix',
  record({ size: int(1, 200), resumeAt: int(0, 200), readBufferSize: int(1, 32), chunkSize: int(1, 32) }),
  async ({ size, resumeAt, readBufferSize, chunkSize }) => {
    const offset = Math.min(resumeAt, size);
    const source = Uint8Array.from(Array.from({ length: size }, (_, index) => (index * 17 + 3) & 0xff));
    const reader = new StreamingFileChunkReader(
      new BufferFile([source], 'payload') as unknown as File,
      readBufferSize,
      offset,
    );
    const bytes: number[] = [];
    for (;;) {
      const { chunk, isLastChunk } = await reader.readNextChunk(chunkSize);
      if (chunk) bytes.push(...chunk);
      if (isLastChunk) break;
    }
    assert.deepEqual(Uint8Array.from(bytes), source.slice(offset));
  },
);

const jsonGen = map(
  record({
    name: string(16),
    note: oneOf(string(24), constant('含"引号"与\\反斜杠的 CJK 文本')),
    score: int(-1_000_000, 1_000_000),
  }),
  (value) => JSON.stringify(value),
);

forAll(
  'metadata: split → join reproduces the json',
  record({ json: jsonGen, maxMessageBytes: int(1280, 4096) }),
  ({ json, maxMessageBytes }) => {
    const chunks = splitMetadataJson(json, maxMessageBytes);
    assert.ok(chunks.length >= 1);
    assert.equal(chunks.join(''), json);
  },
);

forAll(
  'metadata: out-of-order and duplicate chunks reassemble once',
  record({ json: jsonGen, maxMessageBytes: int(1280, 4096), seed: int(0, 0xffffffff) }),
  ({ json, maxMessageBytes, seed }) => {
    const chunks = splitMetadataJson(json, maxMessageBytes);
    const order = shuffle(createRng(seed), chunks.map((_, index) => index));
    const parts = order.map((index) => chunks[index]!);
    const assembler = createMetadataChunkAssembler();
    let result = assembler.push(null);
    for (let index = 0; index < parts.length; index += 1) {
      result = assembler.push({ transferId: 'transfer-1', index: order[index]!, total: parts.length, data: parts[index]! });
      if (index < parts.length - 1) {
        assert.equal(result.status, 'pending');
        if (index % 2 === 0) {
          const duplicate = assembler.push({
            transferId: 'transfer-1',
            index: order[index]!,
            total: parts.length,
            data: parts[index]!,
          });
          assert.equal(duplicate.status, 'pending');
        }
      }
    }
    assert.equal(result.status, 'complete');
    if (result.status === 'complete') assert.equal(result.json, json);
    assert.equal(assembler.getState().transferId, null);
  },
);

forAll(
  'metadata: non-positive total and out-of-range index are rejected',
  record({ total: oneOf(constant(-1), constant(0)), index: int(-2, 3) }),
  ({ total, index }) => {
    const assembler = createMetadataChunkAssembler();
    const result = assembler.push({ transferId: 'transfer-1', index, total, data: 'x' });
    assert.equal(result.status, 'invalid');
    if (result.status === 'invalid') assert.equal(result.reason, 'malformed');
    assert.equal(assembler.getState().received, 0);
  },
);

forAll(
  'metadata: index outside a positive total is rejected',
  record({ total: int(1, 8), offset: int(0, 8) }),
  ({ total, offset }) => {
    const index = total + offset;
    const assembler = createMetadataChunkAssembler();
    const result = assembler.push({ transferId: 'transfer-1', index, total, data: 'x' });
    assert.equal(result.status, 'invalid');
  },
);
