# Two phones: a shop and a customer

`/shop.html` is the shop's phone and `/wallet.html` is the customer's. Each makes its own key and keeps it in its own browser. They have no server in common: both read BSV **testnet** through the relay, and they pass codes to each other by camera.

## Try it
1. Open the site on the shop's phone and tap **Open the shop**. Send about 20,000 free test satoshis to the address it shows (https://bsvfaucet.com/, sign-in required).
2. The shop shows a code. The customer scans it with their phone's camera app, and their wallet opens.
3. **Give:** the shop scans the customer's code, picks an amount and taps **Give**. The voucher appears on the customer's phone by itself.
4. **Use:** the customer taps **Use it**. The shop scans that code and taps **Accept it**.
5. The shop's phone now shows a code. The customer scans it and taps **Approve**. The shop's own phone turns to **Paid**.

The customer needs no coins. The shop pays every fee.

## What each phone checks
| | |
|---|---|
| Shop, before accepting | The voucher was issued by this shop's key, every step since then was signed by its holder, and it has not been spent. |
| Customer, before approving | The request redeems exactly this voucher, at the shop that issued it, with that shop's signed consent. |
| Shop, before saying "Paid" | Testnet has the redemption, signed by both. The customer's screen counts for nothing. |

A photo of a customer's code is useless without their key. A signed transaction is saved before it is sent, and trying again sends the same bytes, so a lost connection cannot create a second voucher. A withdrawn request stops working once the shop uses that coin for something else.

## Limits
1. **"Paid" is not final until a block, about 20 minutes on testnet.** A customer with modified software could send a competing transaction in that time. The network normally keeps the first one it sees, but that is not a guarantee.
2. **The wallet cannot tell who a shop is.** It shows the start and end of the shop's key. Real names need a list of known shops.
3. **The key is the voucher.** Clearing the browser's data, or losing the phone, destroys it. There is no backup or recovery.
4. **Same browser.** A code opens in the phone's default browser, so the wallet must live there. Private windows forget everything.
5. **The phones do not use the durable ledger**, which is not hosted yet. With it, the customer would not need the second scan, and a payment provider could trigger vouchers.
6. The wallet cannot pass a voucher to someone else yet, although the shop would honour it.

## Tests
- `test/phones/`: both phones with real signatures on a stand-in network that checks scripts, fees and double spends. Includes forged, copied and raised vouchers, forged requests, double use, lost replies, spam and an explorer that lies.
- `scripts/two-phones.mjs`: the real pages in Chrome as two phones with separate storage, passing each code as a link. Also checks that other tabs do not overwrite each other, that no private key appears in any request, that nothing is loaded from another server, and that a page which cannot start says so.
- The QR generator was compared bit by bit with OpenCV's for all 40 sizes. No code has been scanned with a real phone by the developer yet.
