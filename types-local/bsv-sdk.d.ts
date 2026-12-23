// Offline-only shim: lets the project compile where npm is unreachable by
// declaring the @bsv/sdk names this package imports as `any` (values and
// types). It adds NO type information and is never used by tsconfig.json; CI
// type-checks every @bsv/sdk call against the real declarations of the locked
// version.
declare module '@bsv/sdk' {
  export const Hash: any;
  export const P2PKH: any;
  export const SatoshisPerKilobyte: any;
  export const Spend: any;
  export const Teranode: any;
  export type PrivateKey = any;
  export const PrivateKey: any;
  export type PublicKey = any;
  export const PublicKey: any;
  export type Signature = any;
  export const Signature: any;
  export type Script = any;
  export const Script: any;
  export type LockingScript = any;
  export const LockingScript: any;
  export type UnlockingScript = any;
  export const UnlockingScript: any;
  export type Transaction = any;
  export const Transaction: any;
  export type TransactionInput = any;
}
