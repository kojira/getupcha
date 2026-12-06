// Test only: a structurally valid mainnet BOLT 11 invoice with an amount and a
// description hash (`h`); the signature is random bytes (we never check it,
// see decodeBolt11). Used by the unit tests and the mocked LNURL server in E2E.
import { bech32 } from '@scure/base';

function tagged(type: number, words: number[]): number[] {
  return [type, words.length >> 5, words.length & 31, ...words];
}

export function fakeBolt11(msat: number, descriptionHashHex: string, nowSec = Math.floor(Date.now() / 1000)): string {
  if (msat % 1000 !== 0) throw new Error('whole sats only in this helper');
  const hrp = `lnbc${msat / 1000 * 10}n`;
  const ts: number[] = [];
  for (let i = 6; i >= 0; i--) ts.push(Math.floor(nowSec / 32 ** i) % 32);
  const hash = Uint8Array.from(descriptionHashHex.match(/../g)!.map((h) => parseInt(h, 16)));
  const payHash = crypto.getRandomValues(new Uint8Array(32));
  const words = [
    ...ts,
    ...tagged(1, bech32.toWords(payHash)), // p: payment hash
    ...tagged(23, bech32.toWords(hash)), // h: description hash
    ...bech32.toWords(crypto.getRandomValues(new Uint8Array(65))).slice(0, 104), // signature + recovery id
  ];
  return bech32.encode(hrp, words, false);
}
