// Public BSV TESTNET data read from WhatsOnChain on 2026-12-22. This is somebody else's transaction,
// not a Tick voucher. It shows the proof code works on a real 1,141-transaction testnet block.
// The header hash and proof of work are recomputed here, so a transcription error would fail.
import {test} from 'node:test'; import assert from 'node:assert/strict'; import {parseHeader, merkleRoot, POW_LIMITS} from '../core/proof.mjs'; import {internalHash} from '../core/tx.mjs';
const txid = '5dc466a57f3b5d8c7ce5a8e38aea02e22d89508cda3c7b7a1e5db509c4ac0404', nodes = `c6796d1bbb7b2fbd63e9ce83a6a27b6a3701d97b805f56008f9b6cc145096c23
e3425594d5efb1f55693130043c065a9a5602db6482c026187a2df62458c199d
e992599c39dacebd7d8afe12716aecf5e4f185ce46874c96130a6c85d53e731d
82c144f268b3bbcaef4401cfc4226ecf2ed1cbd6d62778b8c1cfe01064a3dfb1
2d37fcce5f29a9f673b26ca3f892df39fc4250de64adcd786e97d7ee80b881b8
d90cd539dbebed41bee63ddc24af7a792e2136b51ddd3b04206b5502257155af
562585425f2844112402c8cb6417a25d572177ded961235a4f16b7f2bb323ae2
15d7cdf3c726b04c838cc332e2e3157b1108adb69a7f6e8decf36f57f762dad3
fe957f9649a5400327d721cf926cf850bed827ca8e7f71d91c98d214fda0bcfe
0021dcd9e3ba618514be3f1ccaa77cb6a6dc116c57d39f206f826d7815003448
ff38d55af5de9d5519296b3e146ab3502c61bf9afe84cc70d38e5c2f57ae29b7`.split('\n');
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
test('real testnet block 1776394: header work and transaction inclusion verify', () => {
  const header = Buffer.concat([u32(536870912), internalHash('000000000016a7f22fe85100933d94ff0be123f7480302265d0d31484eb8ba6f'), internalHash('eba4e4035dfe0198051647d6ba85b7e70882039786680b2aff33967971834a4a'), u32(1797951324), u32(0x1b1a0035), u32(661358170)]).toString('hex');
  const h = parseHeader(header, POW_LIMITS.testnet); assert.equal(h.hash, '00000000000a6c9f634b423ae961cea70e0c3edede1c4447422b0478a13c7fd1');
  assert.equal(merkleRoot(txid, 1, nodes), h.merkleRoot); assert.notEqual(merkleRoot(txid, 3, nodes), h.merkleRoot);
});
