// Offline-only shim: declares @bsv/sdk as an untyped module so the protocol core
// can be compiled where npm is unreachable. It adds NO type information and is
// never used by tsconfig.json; CI type-checks every @bsv/sdk call against the
// real declarations of the locked version.
declare module '@bsv/sdk';
