// Offline cross-implementation checks run in the browser against the official
// @bsv/sdk. fixtures.json is produced at build time by the dependency-free core
// (node:crypto signer), so agreement here means two independent implementations
// agree: signatures, BIP143/FORKID sighash, txids, script templates.
import { LockingScript, PushDrop, Transaction } from '@bsv/sdk';
import * as P from './lib/protocol/index.js';
import { sdkCrypto } from './lib/chain/sdk-crypto.js';
import { TestnetKey, buildIssueTx, buildRedeemTx, buildSplitTx, buildTransferTx, sdkScriptVerifier, txView, verifyScriptsLocally } from './lib/chain/sdk.js';

const h = P.hexToBytes;

function syntheticFunding(to, satoshis = 50_000n) {
  const view = P.finalizeTx(
    {
      version: 1,
      lockTime: 0,
      inputs: [{ prevout: { txid: P.bytesToHex(sdkCrypto.randomBytes(32)), vout: 0 }, unlockingScript: Uint8Array.of(0x51, 0x51), sequence: 0xffffffff }],
      outputs: [{ satoshis, lockingScript: P.buildP2PKH(to.pubKeyHash) }],
    },
    sdkCrypto.sha256,
  );
  return Transaction.fromHex(P.bytesToHex(view.raw));
}

async function sdkWorld() {
  const k = { merchant: TestnetKey.generate(), sponsor: TestnetKey.generate(), alice: TestnetKey.generate(), bob: TestnetKey.generate(), eve: TestnetKey.generate() };
  const split = await buildSplitTx({ payer: k.merchant, source: { sourceTransaction: syntheticFunding(k.merchant), vout: 0 }, recipients: [k.merchant, k.merchant, k.merchant, k.sponsor, k.sponsor, k.sponsor], satoshisEach: 1000 });
  const registry = new P.MerchantRegistry([{ merchantId: 'cafe-tick', displayName: 'Cafe', publicKey: k.merchant.publicKey, status: 'active' }], sdkCrypto);
  const index = new P.VoucherIndex({ crypto: sdkCrypto, registry, verifyScript: P.templateScriptVerifier(sdkCrypto) });
  const slot = (vout) => ({ sourceTransaction: split, vout });
  const issue = (to) => buildIssueTx({ merchant: k.merchant, anchor: slot(0), recipientPubKey: to.publicKey, cents: 2500, termsDigest: P.termsDigestOf(sdkCrypto, 'terms') });
  return { k, split, index, slot, issue, sources: [txView(split)] };
}

export async function runSelfTest(report) {
  const check = async (name, fn) => {
    try {
      const r = await fn();
      report(name, r === true, r === true ? '' : String(r));
    } catch (e) {
      report(name, false, e?.message ?? String(e));
    }
  };
  const fx = await (await fetch('./lib/fixtures.json')).json();

  await check('secp256k1: SDK derives the known public key for private key 1', () =>
    P.bytesToHex(sdkCrypto.publicKeyFromPrivate(h('00'.repeat(31) + '01'))) === '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');

  await check('SDK verifies a node:crypto signature; rejects it for another message', () =>
    sdkCrypto.verify(h(fx.signature.pub), h(fx.signature.msg), h(fx.signature.sig)) && !sdkCrypto.verify(h(fx.signature.pub), h(fx.signature.msg + '00'), h(fx.signature.sig)));

  await check('txid: SDK and core agree on core-built transactions', () =>
    fx.txs.every((t) => Transaction.fromHex(t.hex).id('hex') === t.txid && P.parseTxHex(t.hex, sdkCrypto.sha256).txid === t.txid));

  await check('SDK interpreter accepts core-signed anchor (P2PKH) and voucher inputs', () => {
    const verify = sdkScriptVerifier();
    const v = (name) => P.parseTxHex(fx.txs.find((t) => t.name === name).hex, sdkCrypto.sha256);
    const funding = v('funding');
    const genesis = v('genesis');
    const transfer = v('transfer');
    return verify(genesis, 0, funding.outputs[0]) && verify(transfer, 0, genesis.outputs[0]);
  });

  await check('SDK interpreter rejects a core-built forged owner signature', () => {
    const v = (name) => P.parseTxHex(fx.txs.find((t) => t.name === name).hex, sdkCrypto.sha256);
    return sdkScriptVerifier()(v('forged'), 0, v('genesis').outputs[0]) === false;
  });

  await check('official PushDrop.decode reads the TICK1 voucher lock', () => {
    const genesis = P.parseTxHex(fx.txs.find((t) => t.name === 'genesis').hex, sdkCrypto.sha256);
    const d = PushDrop.decode(LockingScript.fromHex(P.bytesToHex(genesis.outputs[0].lockingScript)));
    const ours = P.parseVoucherLockingScript(genesis.outputs[0].lockingScript);
    return d.lockingPublicKey.toDER('hex') === P.bytesToHex(ours.ownerPubKey) && d.fields.every((f, i) => P.bytesToHex(Uint8Array.from(f)) === P.bytesToHex(ours.fields[i]));
  });

  await check('core testnet address encoding matches SDK toAddress', () => {
    const k = TestnetKey.generate();
    return k.address === k.sdk().toAddress([0x6f]) && /^[mn]/.test(k.address);
  });

  await check('SDK-built issue → transfer → redeem: SDK interpreter and core index agree', async () => {
    const w = await sdkWorld();
    const { tx: g, voucher } = await w.issue(w.k.alice);
    const id = P.bytesToHex(voucher.voucherId);
    if (!verifyScriptsLocally(g) || w.index.admit(txView(g), { sources: w.sources }).geneses[0] !== id) return 'genesis failed';
    const t = await buildTransferTx({ voucher: { sourceTransaction: g, vout: 0 }, owner: w.k.alice, newOwnerPubKey: w.k.bob.publicKey, feeSource: w.slot(3), feePayer: w.k.sponsor });
    if (!verifyScriptsLocally(t) || w.index.admit(txView(t)).spends[0]?.kind !== 'transfer') return 'transfer failed';
    const r = await buildRedeemTx({ voucher: { sourceTransaction: t, vout: 0 }, owner: w.k.bob, redeemer: w.k.merchant, feeSource: w.slot(1) });
    if (!verifyScriptsLocally(r) || w.index.admit(txView(r)).spends[0]?.kind !== 'redeem') return 'redeem failed';
    return w.index.lookup(id).status === 'redeemed' || 'not redeemed';
  });

  await check('attack: unauthorized signer is invalid for the SDK and refused by the index', async () => {
    const w = await sdkWorld();
    const { tx: g } = await w.issue(w.k.alice);
    w.index.admit(txView(g), { sources: w.sources });
    const bad = await buildTransferTx({ voucher: { sourceTransaction: g, vout: 0 }, owner: w.k.eve, newOwnerPubKey: w.k.eve.publicKey, feeSource: w.slot(3), feePayer: w.k.sponsor });
    return !verifyScriptsLocally(bad) && w.index.admit(txView(bad)).rejected[0]?.code === 'SCRIPT_INVALID';
  });

  await check('attack: double spend leaves the voucher conflicted (fail closed)', async () => {
    const w = await sdkWorld();
    const { tx: g, voucher } = await w.issue(w.k.alice);
    w.index.admit(txView(g), { sources: w.sources });
    const v0 = { sourceTransaction: g, vout: 0 };
    const a = await buildTransferTx({ voucher: v0, owner: w.k.alice, newOwnerPubKey: w.k.bob.publicKey, feeSource: w.slot(3), feePayer: w.k.sponsor });
    const b = await buildTransferTx({ voucher: v0, owner: w.k.alice, newOwnerPubKey: w.k.eve.publicKey, feeSource: w.slot(4), feePayer: w.k.sponsor });
    w.index.admit(txView(a));
    w.index.admit(txView(b));
    return w.index.lookup(P.bytesToHex(voucher.voucherId)).status === 'conflicted';
  });

  await check('attack: altered value is chain-valid but burns the voucher', async () => {
    const w = await sdkWorld();
    const { tx: g, voucher } = await w.issue(w.k.alice);
    w.index.admit(txView(g), { sources: w.sources });
    const fields = P.parseVoucherLockingScript(P.hexToBytes(g.outputs[0].lockingScript.toHex())).fields.slice();
    fields[4] = P.u64be(999999n);
    const t = await buildTransferTx({ voucher: { sourceTransaction: g, vout: 0 }, owner: w.k.alice, newOwnerPubKey: w.k.bob.publicKey, feeSource: w.slot(3), feePayer: w.k.sponsor, fieldsOverride: fields });
    w.index.admit(txView(t));
    const s = w.index.lookup(P.bytesToHex(voucher.voucherId));
    return (verifyScriptsLocally(t) && s.status === 'burned' && s.history[0].burnReason === 'ALTERED_SUCCESSOR') || `${s.status}`;
  });

  await check('network guard refuses mainnet endpoints, addresses and WIFs', () => {
    const refuses = (fn) => {
      try {
        fn();
        return false;
      } catch (e) {
        return e.code === 'NETWORK_GUARD';
      }
    };
    return (
      refuses(() => P.assertTestnetEndpoint('https://arcade-us-1.bsvblockchain.tech/tx')) && // guard-allow: mainnet URL the guard must refuse
      refuses(() => P.decodeTestnetAddress('1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH', sdkCrypto.sha256)) &&
      refuses(() => P.decodeTestnetWif('KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn', sdkCrypto.sha256)) // guard-allow: public vector (private key = 1)
    );
  });
}
