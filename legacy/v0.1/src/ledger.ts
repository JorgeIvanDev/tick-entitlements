/** In-memory reference model, NOT a wallet, blockchain, or authorization layer.
 * The caller supplies authenticated principals and validated payment references.
 * Outpoints are simulated opaque identifiers. Never use with real value. */
export type Voucher = Readonly<{id:string; merchant:string; cents:number; currency:'USD'; termsHash:string; owner:string; outpoint:string; status:'active'|'redeemed'; revision:number}>;
export type Issue = {id:string; merchant:string; cents:number; termsHash:string; owner:string; paymentRef:string; outpoint:string};
const requireText=(value:string)=>{if(typeof value!=='string'||!value.trim())throw Error('missing identifier');};
export class Ledger {
  #merchants:Set<string>; #vouchers=new Map<string,Voucher>(); #payments=new Map<string,{fingerprint:string,id:string}>(); #used=new Set<string>();
  constructor(merchants:readonly string[]){merchants.forEach(requireText);this.#merchants=new Set(merchants);}
  #save(v:Voucher):Voucher{const frozen=Object.freeze({...v});this.#vouchers.set(v.id,frozen);return frozen;}
  #fresh(outpoint:string){requireText(outpoint);if(this.#used.has(outpoint))throw Error('outpoint reused');}
  #active(id:string,expected:string):Voucher{const v=this.#vouchers.get(id);if(!v||v.status!=='active'||v.outpoint!==expected)throw Error('stale or inactive voucher');return v;}
  get(id:string){return this.#vouchers.get(id);}
  issue(actor:string,i:Issue):Voucher{
    if(actor!==i.merchant||!this.#merchants.has(actor))throw Error('unauthorized merchant');
    [i.id,i.owner,i.paymentRef,i.outpoint].forEach(requireText);
    if(!Number.isSafeInteger(i.cents)||i.cents<=0)throw Error('invalid denomination');
    if(!/^[a-f0-9]{64}$/.test(i.termsHash))throw Error('invalid terms hash');
    const key=JSON.stringify([i.merchant,i.paymentRef]);const fingerprint=JSON.stringify([i.id,i.merchant,i.cents,i.termsHash,i.owner,i.outpoint]);
    const prior=this.#payments.get(key);if(prior){if(prior.fingerprint!==fingerprint)throw Error('payment replay mismatch');return this.#vouchers.get(prior.id)!;}
    if(this.#vouchers.has(i.id))throw Error('voucher exists');this.#fresh(i.outpoint);
    const v=this.#save({id:i.id,merchant:i.merchant,cents:i.cents,currency:'USD',termsHash:i.termsHash,owner:i.owner,outpoint:i.outpoint,status:'active',revision:0});
    this.#used.add(i.outpoint);this.#payments.set(key,{fingerprint,id:i.id});return v;
  }
  transfer(actor:string,id:string,expected:string,newOwner:string,nextOutpoint:string):Voucher{
    const v=this.#active(id,expected);if(actor!==v.owner)throw Error('unauthorized owner');requireText(newOwner);this.#fresh(nextOutpoint);
    this.#used.add(nextOutpoint);return this.#save({...v,owner:newOwner,outpoint:nextOutpoint,revision:v.revision+1});
  }
  redeem(ownerActor:string,merchantActor:string,id:string,expected:string):Voucher{
    const v=this.#active(id,expected);if(ownerActor!==v.owner||merchantActor!==v.merchant||!this.#merchants.has(merchantActor))throw Error('unauthorized redemption');
    return this.#save({...v,status:'redeemed',revision:v.revision+1});
  }
  outstanding(merchant:string):bigint{let total=0n;for(const v of this.#vouchers.values())if(v.merchant===merchant&&v.status==='active')total+=BigInt(v.cents);return total;}
}
