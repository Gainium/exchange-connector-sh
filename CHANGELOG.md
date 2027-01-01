# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.33.23] - 2027-01-01

### Fixed

- OKX spot: looking up an order that cost nothing now returns the zero fee with its coin. OKX states the zero fee and zero rebate in two different coins, and the coin was left out, so the zero could not be used.

## [1.33.22] - 2027-01-01

### Fixed

- Bybit futures: a market order that closes a position and is refused because the account sent too many orders in one second is now sent again after about a quarter of a second instead of a full second. Other orders refused for the same reason get two more tries before they are given up

## [1.33.21] - 2027-01-01

### Fixed

- Bybit futures and Bitget futures: account fills are now read for the symbol asked for. When many positions were closed on the exchange at once, the fills that closed one of them could be missing from the answer, so its closing price stayed unknown

## [1.33.20] - 2026-12-31

### Fixed

- Binance account fills now say when the list was cut short, so an incomplete list is no longer taken for a complete one

## [1.33.19] - 2026-12-31

### Fixed

- Hyperliquid, Binance, Bitget and Coinbase: a request held by the connector's own rate limiter is sent when the limit window rolls over; waking exactly on the boundary no longer costs a second full window

## [1.33.18] - 2026-12-31

### Fixed

- Hyperliquid open orders and positions name the builder dexes an answer leaves out (`skippedDexes`), so a shortened list is no longer taken for the whole one
- Hyperliquid open orders for one symbol always read the dex that lists it
- `GET /open/all` and `GET /positions` accept `full=true`, which reads every Hyperliquid builder dex; the answer is marked `incomplete` if one could not be read

## [1.33.17] - 2026-12-30

### Fixed

- Coinbase candles: a request for about 300 bars ending at the current bar no longer fails with "start must not be in the future"

## [1.33.16] - 2026-12-29

### Fixed

- Hyperliquid perps balances now also say how much is free in each wallet (the main wallet and every builder market), next to the unchanged total. A wallet that cannot be read is marked as unread instead of being left out, and the read fails when no wallet answers.

## [1.33.15] - 2026-12-29

### Fixed

- Bybit unified accounts in cross margin report the margin their collateral coins can fund for USDT and USDC contracts, not only the USDT or USDC held.

## [1.33.14] - 2026-12-29

### Fixed

- A leverage change can name its side: on a hedge-mode account with isolated margin, Bybit, Bitget and OKX then keep the other side's leverage. Empty Bybit positions are reported on their own side.

## [1.33.13] - 2026-12-29

### Security

- Updated the axios web-request library to 1.22.0 and semver to 7.8.6.

## [1.33.12] - 2026-12-26

### Fixed

- Kraken futures: positions and fills can be read for a perpetual the exchange no longer lists. The connector asked for it under a spelling Kraken does not use, so an open position on it looked like no position. The positions answer now carries `removedContracts: true`.
- Bitget coin-margined on a unified account: the orders Bitget places to settle a delisted contract are returned as account fills marked `fillType: 'settlement'`, and the answer carries `settlements: true`.

## [1.33.11] - 2026-12-26

### Fixed

- Bybit account fills include the settlement of a delisted futures contract

## [1.33.10] - 2026-12-26

### Fixed

- The Bitget futures just-closed bar test no longer depends on the day of the week it runs on

## [1.33.9] - 2026-12-26

### Fixed

- The Coinbase product list is read to its last page. If a page fails or the list cannot be completed, the request returns an error instead of a partial list.

## [1.33.8] - 2026-12-26

### Fixed

- Bitget unified accounts: on a spot connection, funds held by resting orders are now reported as locked on every coin. They were left out of the balance when the wallet held several coins.

## [1.33.7] - 2026-12-25

### Added

- `GET /venueAccount` reads a Bybit unified account as the venue reports it: margin mode, available balance, the USDT wallet figures, the spot order limit for a symbol and side, and the open linear positions. Read-only; other exchanges answer that it is not available.

## [1.33.6] - 2026-12-24

### Fixed

- Kraken Futures: an order that fills in steps is no longer reported as fully filled while part of it is still open

## [1.33.5] - 2026-12-23

### Fixed

- Bitget futures candles read shortly after they close now carry the finished open, high, low, close and volume at every interval.

## [1.33.4] - 2026-12-23

### Fixed

- 3-day and monthly candles are now served for Coinbase, OKX, Bybit, KuCoin, Bitget, Hyperliquid and Kraken, spot and futures. Monthly candles follow UTC calendar months. 6-hour candles now load on Hyperliquid and Kraken futures, and 3-minute, 2-hour and 8-hour candles on Kraken futures.

## [1.33.3] - 2026-12-23

### Fixed

- 6-hour and 12-hour candles are now served for Coinbase, OKX, Bybit, KuCoin and Bitget. Coinbase 3-minute, 4-hour, 8-hour and weekly candles, and OKX and Bybit 8-hour candles, now have the width that was asked for. A timeframe an exchange cannot provide is answered with an error instead of candles of another width.

## [1.33.2] - 2026-12-22

### Added

- Bitget: diagnostic logging only. When Bitget accepts a cancel but the order still reads back as open, the connector now logs Bitget's reply to the cancel next to the status read back. How orders are cancelled is unchanged.

## [1.33.1] - 2026-12-22

### Fixed

- Bitget one-way positions report their real direction; OKX and Hyperliquid no longer answer "nothing open" when part of a read failed; OKX swap and KuCoin futures orders can be canceled by order id; Bybit contracts state their largest market order

## [1.33.0] - 2026-12-14

### Added

- Aster perpetuals (`asterUsdm`): agent-wallet (EIP-712) signing, balances, positions, orders, leverage, margin and hedge mode, candles, prices and fees, with optional builder fee parameters
- Aster spot (`aster`): same agent-wallet signing and nonce source as perpetuals, spot balances, orders, fees, candles and prices, outcome markets left out of exchange info, optional builder fee parameters, and a spot-permission check on verify, a MARKET order read back until filled (spot answers it unfilled), and refusals mapped from live answers (min order value as a notional refusal, builder fee above the approved cap as builder not approved)

## [1.32.3] - 2026-12-14

### Fixed

- Hyperliquid spot candles from /datafeed/candles: the route called a client from another exchange's branch and failed every request; it now uses the Hyperliquid spot client.

## [1.32.2] - 2026-12-14

### Fixed

- Maker rebates are now reported as a negative order fee instead of being dropped, including the separate spot rebate field on OKX; a settled OKX order with no fee is reported as a free fill

## [1.32.1] - 2026-12-14

### Fixed

- Hyperliquid: a builder-fee approval above the required fee now counts as approved (was exact match only), and an order refused for a missing builder-fee approval says how to re-approve it.

## [1.32.0] - 2026-12-13

### Added

- Read-only `GET /accountLog`: Kraken Futures account-log entries (fee, realised P&L, trade price, execution id and entry type per fill, liquidation or funding entry), newest first, paged by `before`; other venues answer NOTOK

## [1.31.0] - 2026-12-13

### Added

- Read-only `GET /balanceRaw`: Kraken spot balance rows as the venue reports them (balance, credit, credit_used, hold_trade), before they are reduced to free/locked. Every other venue answers NOTOK.

## [1.30.13] - 2026-12-13

### Fixed

- Bitget: a classic-account leverage change that the venue refuses now returns the venue's reason instead of an internal server error, and on isolated hedge-mode accounts both per-side leverage calls are awaited and a refusal is reported.

## [1.30.12] - 2026-12-07

### Security

- Updated the WebSocket library to 8.23 for a published security advisory

## [1.30.11] - 2026-12-02

### Fixed

- Binance spot exchange info now reports the pair's price band (PERCENT_PRICE_BY_SIDE) as `priceMultiplier`

## [1.30.10] - 2026-11-30

### Fixed

- Kraken spot: tokenized stocks are listed once (the `…x` pair) instead of also showing a duplicate `…SPV` pair

## [1.30.9] - 2026-11-30

### Fixed

- Kraken spot: tokenized stock assets are now included in the asset-name map, and an unmapped asset is logged once instead of on every call

## [1.30.8] - 2026-11-29

### Fixed

- Kraken spot open-orders count and list for one pair matched rows by the AssetPairs key instead of the altname the venue writes on each row, so pairs like BTC, ETH, XRP and ZEC always read zero open orders

## [1.30.7] - 2026-11-29

### Fixed

- Kraken spot orders read back from the venue now carry the platform pair (e.g. `ZEC-EUR`, `BTC-USD`) for pairs whose Kraken name uses the legacy X/Z asset prefixes, instead of the venue's altname or a prefix-stripped guess

## [1.30.6] - 2026-11-28

### Fixed

- Coinbase: a balance reply that arrives with no account list is now retried briefly and then reported as "Coinbase balance response has no accounts", instead of failing at once with `balances.data is not iterable`

## [1.30.5] - 2026-11-28

### Fixed

- When a client order id is in neither active orders nor histo

## [1.30.4] - 2026-11-27

### Fixed

- Binance spot account fills now return the account's own trades on the requested symbol (read in 24 h slices over the 7 days before `sinceMs`), instead of an empty page

## [1.30.3] - 2026-11-27

### Fixed

- Binance USDⓈ-M and COIN-M now answer the account-fills read for a given symbol, telling the bot's own trades apart from hand trades and venue closes, so a futures position closed outside the bot can be priced from the venue's own record
- The account-fills read takes an optional `symbol`; other venues ignore it

## [1.30.2] - 2026-11-27

### Fixed

- Bybit USDT-M and COIN-M futures now report account fills from the execution history, so a position the venue closed outside the bot (a liquidation, auto-deleveraging or a manual close) can be priced from its real fills

## [1.30.1] - 2026-11-26

### Fixed

- OKX fee rates are read per instrument fee group, so pairs outside the USDT group (EUR, USDC, regional fiat, zero-fee) are no longer quoted at the USDT-pair rate

## [1.30.0] - 2026-11-26

### Added

- Bitget USDT-M answers the account-fills read with the futures account's own executions (price, size, direction, quote fee, who placed the order and the venue's trade kind, e.g. a liquidation), instead of an empty page

## [1.29.7] - 2026-11-25

### Fixed

- Bybit unified account: the free USDT/USDC balance is capped at the account's available balance, which nets out open positions' unrealized loss, so the bot no longer sends orders the venue refuses for available balance
- Kraken Futures order lookups answer an order that has aged out of the order-events history from the account fills, instead of reporting it as not found

## [1.29.6] - 2026-11-25

### Fixed

- Bitget USDT-M / USDC-M futures: the free balance is capped at the amount the exchange accepts for a new order, which already subtracts the unrealized loss of open cross positions. It no longer reports more free balance than the exchange will let a bot spend.

## [1.29.5] - 2026-11-22

### Fixed

- Bybit open-order and position reads now follow the venue's page cursor and request the largest page size, so accounts with more rows than one default page get the complete list; a failed or non-terminating page fails the whole read instead of returning a partial list as complete

## [1.29.4] - 2026-11-21

### Fixed

- Bitget classic futures fee refresh asks the pairs the batch rate call leaves out (USDC-M) one by one, so they get the account's own rate instead of the listed one

## [1.29.3] - 2026-11-21

### Fixed

- Bitget classic fee refresh reads every pair's rate in one request per product line, so it finishes inside the caller's deadline

## [1.29.2] - 2026-11-21

### Fixed

- Kraken spot order lookups report the venue's own placement and close times instead of the time of the request

## [1.29.1] - 2026-11-21

### Fixed

- Kraken Futures order lookups report the venue's own update and placement times instead of the time of the request

## [1.29.0] - 2026-11-15

### Added

- Best bid and best ask for a pair (bookTicker) on every supported exchange

## [1.28.1] - 2026-11-13

### Fixed

- Kraken: a batch order lookup the venue rejects (for example a key without order-query permission) now answers with the venue's reason instead of an unhandled server error.

## [1.28.0] - 2026-11-11

### Added

- KuCoin: a key from a Unified Trading Account (UTA) is now refused when it is connected, with an explanation, instead of connecting and then failing every order. KuCoin accepts UTA trading requests only on its UTA API, which is not supported yet

## [1.27.30] - 2026-11-09

### Fixed

- Kraken spot: an order answered with EService:Timeout is no longer re-sent blind; it is looked up by its client id first, like other ambiguous timeouts, so it cannot be placed twice.

## [1.27.29] - 2026-11-09

### Fixed

- Kraken spot: an order answered with an ambiguous timeout error (Expired request / Deadline elapsed) is now looked up by its client id before anything else — returned if it was placed, re-sent once only if it is definitely absent — instead of being reported as failed and left unplaced.

## [1.27.28] - 2026-11-08

### Fixed

- Kraken spot key verification also checks the "Query open orders & trades" and "Cancel & close orders" permissions (a read of open orders, and a cancel addressed to a random client order id no order carries) and refuses a key that lacks either, with the permission to enable. A key that could only place orders used to pass, and its bots could neither see nor cancel their orders.

## [1.27.27] - 2026-11-03

### Fixed

- Hyperliquid: cancelling an order by its exchange order id (the id this connector reports as `orderId`) sent that id to Hyperliquid as a client order id, which Hyperliquid rejects as malformed, so the cancel always failed. It now cancels by the exchange order id and reads the order back by that id; a client-order-id-shaped value is still cancelled by client order id. Orders placed outside Gainium, which have no client order id, can now be cancelled this way too.

## [1.27.26] - 2026-10-31

### Fixed

- Hyperliquid: Hyperliquid's fill history only keeps an account's most recent fills, so reading back an order placed long enough ago could find none of its fills and report a real execution as zero. A cancelled order's executed size is now lowered below the original-minus-remaining size only when the retained history reaches back to the order's placement; otherwise the previous size is kept, priced from the fills that were found, and a warning is logged.

## [1.27.25] - 2026-10-31

### Fixed

- Hyperliquid: reading back a cancelled order whose remaining size had been lowered without a trade (Hyperliquid shrinks a resting reduce-only order to the position it can still reduce) reported the difference between the original and remaining size as executed. `getOrder` already reads the order's fills from Hyperliquid's fill history; when that history was read to the end and holds less than that difference, the executed size, quote and fee now come from those fills, which is zero when the order never traded. A history that could not be read to the end keeps the previous answer.

## [1.27.24] - 2026-10-31

### Fixed

- Kraken Futures: an order no longer on the open-orders view was read back from the order history as it looked when it was placed. A MARKET order that executed a small part on placement and the rest a moment later was reported as partly filled at that small part, on every read. The read-back now uses the order's latest recorded state and, when that still shows less than the order size, adds up the account fills recorded for the order.

## [1.27.23] - 2026-10-29

### Fixed

- Kraken Futures candles came back as mark-price candles. `getCandles` asked Kraken's charts API for `mark` candles, which carry mark prices and a volume of 0 on every bar, while the live price feed delivers trade candles. A futures series loaded through this endpoint and then extended live mixed two price sources, and volume-based indicators read 0 over the loaded part. It now asks for `trade` candles.

## [1.27.22] - 2026-10-29

### Fixed

- Kraken Futures: cancelling an order that had already part-filled could under-report what it executed. When fills raced the cancel, only the fills in the cancel response were counted and the order's earlier fills were dropped, so a part-filled order could report too small a size, or report as partially filled when the race completed it. The executed size now adds the fills Kraken says the order had before this response to the ones in it, without counting a fill twice when a snapshot already includes it. When the order filled before the cancel response, the response's own average price no longer stands in for the whole order: the average is read from the order's fills instead.
- Hyperliquid: an order's fee and average fill price could be computed from only part of its fills. They are read from the account's fill history, which returns a limited number of fills per request, so on a busy account an order's fills could be cut off. The history is now read page by page until the fills add up to the order's executed size. If they still fall short, the fee is left out so the caller keeps its estimate instead of an under-reported fee, and the price is logged as coming from those fills only.

## [1.27.21] - 2026-10-24

### Fixed

- Binance spot: the fills of an order that trades at placement now carry Binance's own trade id, so each fill can be matched to the exchange's trade history exactly. Binance sends a `tradeId` on every fill of the full placement response, but the client library's type omits it, so a made-up `<orderId>-<index>` was reported instead. That placeholder is still used when a fill arrives without a usable trade id (including the `-1` Binance reports for smart order routing allocations). Binance futures placements return no fills, so they are unchanged.

## [1.27.20] - 2026-10-21

### Fixed

- Kraken spot: when a just-placed order could not be read back right away, the placement answer reported Kraken's order id as the client order id. It now carries the client order id that was sent.

## [1.27.19] - 2026-10-19

### Fixed

- Bitget spot limit orders that have not filled yet are reported at their limit price. Bitget sends an average price of 0 until the order fills, and that 0 was reported as the order's price.

## [1.27.18] - 2026-10-18

### Fixed

- KuCoin orders that closed with nothing executed are reported CANCELED. A market order KuCoin closes unexecuted (for example, for lack of funds) carries no `cancelExist` flag, so it was reported FILLED with an executed quantity of 0.

## [1.27.17] - 2026-10-18

### Fixed

- Bitget stock token (Reality) orders refused while the token's trading session is closed now say the market is closed, instead of Bitget's bare "current operation is not supported". Bitget keeps these tokens listed and priced outside their trading hours, so the refusal was the only signal.

## [1.27.16] - 2026-10-15

### Added

- Futures exchange info reports the delivery time of dated (non-perpetual) contracts on Bybit, Binance and KuCoin, read from each exchange's own instrument fields. Perpetuals report none.

## [1.27.15] - 2026-10-15

### Added

- KuCoin futures exchange info reports each contract's maximum leverage, like Bybit, Bitget, Hyperliquid and OKX already do.

## [1.27.14] - 2026-10-15
### Fixed
- Reverted 1.27.13. Bybit USDT/USDC perpetuals report a quote minimum of 0 again. Bybit accepts API orders on these contracts below its published minimum order value, so reporting that value made bots raise or refuse orders the exchange would have filled.

## [1.27.13] - 2026-10-14
### Fixed
- Bybit USDT/USDC perpetuals and dated futures now report the exchange's minimum order value (`lotSizeFilter.minNotionalValue`) as the pair's quote minimum. It was reported as 0, so an order below the minimum was only caught when Bybit refused it. Inverse contracts keep 1, the contract size.

## [1.27.12] - 2026-10-14
### Fixed
- Binance USDⓈ-M: a negative BNFCR wallet balance on a Multi-Assets (Credits mode) account is now reported in the futures balance as a negative `free`, as the user stream already reports it. The balance read used to write it as 0, so settled losses booked to BNFCR vanished from the stored balance after every refresh and the account's value left them out. Every other asset maps as before.

## [1.27.11] - 2026-10-12
### Security
- Updated dependencies to patched versions.

## [1.27.10] - 2026-10-12
### Fixed
- Binance USDⓈ-M: an account in Multi-Assets mode now reports its pooled available margin (the account-level `availableBalance`) through `/marginAvailableUsd`. Every collateral coin margins every contract in that mode, so a per-asset balance understated what the account could commit — for example an account holding only USDC, with no USDT, trading USDT-quoted perpetuals. Single-asset accounts, COIN-M and spot still report no pool.

## [1.27.9] - 2026-10-09

### Fixed

- OKX: cancelling an order by its OKX order id retried a transient failure through the client-order-id cancel with no client order id, so the retry was refused ("Either client order ID or order ID is required") and the order stayed open. It now retries the same call.

## [1.27.8] - 2026-10-09

### Fixed

- OKX: an order OKX has acknowledged is no longer reported as "Order does not exist" when OKX takes a few seconds to make it readable. The connector keeps reading it back, and a limit order that is still not readable is returned as resting (from OKX's own acknowledgement) instead of as a failure that left it live and untracked.

## [1.27.7] - 2026-10-08

### Changed

- **KuCoin order reconciliation reads the active-orders list.** KuCoin has no lookup for several orders at once, so checking a bot's open orders against the exchange cost one request per order. The connector now answers the check from the account's active orders on the pair (50 per request, the same rate-limit weight as a single order lookup). Orders still active are resolved from that list, converted exactly as a single lookup converts them, and only orders that have since filled or been cancelled are looked up individually. Works for spot (by client order ID) and futures (by KuCoin order ID).

## [1.27.6] - 2026-10-08

### Fixed

- **OKX requests queued behind other accounts' requests.** The connector rate-limited OKX private calls (orders, cancels, order lookups, balances, positions, account settings) in one bucket per method, shared by every OKX account on that connector, and smaller than what OKX allows a single account. A burst from one account parked everyone else's orders. Private calls are now limited per account, at OKX's published per-account rates split across the connector instances. A call that has to wait now waits only until the current window resets, not a whole new window. Public endpoints are unchanged.

### Changed

- **OKX order reconciliation reads the open-orders list.** When a bot checks its open orders against the exchange, OKX answered one order per request. The connector now answers the whole check from the account's open orders on the pair (100 per request): orders still open are resolved from that list, and only orders that have since filled or been cancelled are looked up individually.

## [1.27.5] - 2026-10-07

### Fixed

- **OKX orders reported as refused while live on the exchange.** After OKX accepted an order, the connector read it back. If that read failed, or the answer to the submit was lost, the connector submitted the order again under the same client order ID. OKX answered "client order ID already exists", and the bot wrote off an order that was live on the exchange. A failed read-back now retries only the read. A failed submit asks OKX before submitting again, and an "already exists" answer for an order OKX has returns that order as placed. The order sent to OKX is unchanged.

## [1.27.4] - 2026-10-07

### Fixed

- **Kraken Futures requests queued during busy moments.** Kraken Futures calls were throttled with the Kraken spot rate-limit model: a small bucket refilling at one call every two seconds, plus spot's per-pair order cost. Kraken Futures uses a different limit, a budget of 500 per 10 seconds per key with a published cost per endpoint (1 for an order-status read, 10 for placing or cancelling an order). Futures calls are now charged against that budget, public futures endpoints are not charged, and a Kraken Futures rate-limit rejection pauses the key for one window. Kraken spot limits are unchanged.

## [1.27.3] - 2026-10-03

### Fixed

- **OKX X-Perp orders were sometimes rejected as "Instrument ID ... doesn't exist".** A bot's order on an OKX Europe X-Perp (stock, commodity and crypto `*-USD_UM_XPERP` pairs) must carry the instrument's live ID with its expiry tag. The connector looked that ID up from OKX's public instrument list, held per request, so every order, cancel and order lookup downloaded the whole list again. When that call failed (several bots placing orders at the same moment can trip its rate limit) the failure was ignored and the order went out under the bare pair name, which OKX rejects. The list is now cached once per process and refreshed by a single shared request. Order, cancel and lookup also name the pair they need, so a pair missing from the cache is refetched, and accounts not on OKX Europe resolve X-Perp pairs as well. When OKX does return this error, the ID that was sent is logged and the cache is refreshed on the next call.

## [1.27.2] - 2026-10-01

### Added

- Kraken: one `Kraken broker | <path> | <symbol> | <order ids>` log line per order accepted with the API Partner ID.

## [1.27.1] - 2026-10-01

### Added

- Kraken: orders (spot single and batch, futures) carry the API Partner ID passed as the broker code in the `broker` field. A missing or malformed code sends no `broker`, so placement never depends on it.

## [1.27.0] - 2026-09-27

### Added

- `GET /sharedWallet`: whether a key's spot and futures legs share one wallet (Hyperliquid unified / portfolio-margin, Bitget Unified Trading Account), so callers can store that wallet once instead of once per leg. `null` when undetermined.

## [1.26.3] - 2026-09-26

### Fixed

- **Hyperliquid perpetuals show the balance of Unified Account and Portfolio Margin accounts.** In these account modes Hyperliquid keeps all collateral, including what backs perpetual positions, in the spot ledger, and reports the perpetuals account as empty. The perpetuals balance was read only from that perpetuals account, so a funded account showed zero and bots could not start. The connector now checks the account mode and, for these two modes, reads the perpetuals collateral (USDC and each builder dex's quote token) from the spot ledger, with amounts reserved by margin and open orders shown as locked. Standard accounts are unchanged.

## [1.26.2] - 2026-09-25

### Fixed

- **A KuCoin order refused on every attempt is reported as a refusal, not as an unknown outcome.** Some definitive KuCoin answers, such as insufficient balance, are retried on purpose. Once those retries ran out, the error was returned with the prefix that means the connection itself failed, so callers treated a plain refusal as an order that might have been placed: they asked about it and sent it again, and kept it on record as if it could be resting. The prefix is now added only when at least one attempt failed in a way that could have reached the exchange.

## [1.26.1] - 2026-09-24

### Added

- An order on a Bitget Reality stock token that the exchange accepts while nobody is on the other side of its book now comes back with a `notice` explaining that it will wait for liquidity. Bitget keeps these tokens listed and their price moving around the clock, but for many of them there are no resting orders outside US market hours, so an order placed then is accepted and simply waits. The order is never refused or delayed by the check, and an order on a pair with liquidity carries no notice.

## [1.26.0] - 2026-09-24

### Added

- OKX reports pooled collateral for futures connections on a Multi-currency or Portfolio margin account (`/marginAvailableUsd` = adjusted equity minus initial margin in use, in USD), so an account holding EUR or coins but no USDC can size and open USDC-quoted contracts such as the OKX Europe X-Perps. Other account modes answer `null` and keep the per-coin rule.
- OKX pairs carry an asset class from OKX's own instrument category: equities (including equity ETFs, which OKX does not tell apart) are `stock`, metals and energy are `commodity`; everything else keeps the crypto default. Contributed by a community member.

## [1.25.4] - 2026-09-24

### Fixed

- Bitget fee refreshes stop at the first refusal that belongs to the API key rather than to a pair (IP not on the key's allow-list, key deleted, wrong secret, missing permissions, restricted account), and return that refusal as the call's result. The spot and futures fee readers ask for each listed pair separately, and previously logged such a refusal once per pair and carried on through the whole listing, although no pair could succeed with that key. Refusals about a single pair, such as a delisted symbol, still fall back to the listed rate for that pair only.

## [1.25.3] - 2026-09-24

### Fixed

- The Basic-mode refusal message now states Bitget's conditions for Advanced mode — at least 1,000 USD of account equity and no open orders, positions or debts — so a smaller account is not sent looking for a setting Bitget does not offer it.

## [1.25.2] - 2026-09-24

### Fixed

- An order Bitget refuses because the Unified Trading Account is in Basic mode now says what to do. Unified accounts start in Basic mode, which does not support coin-margined (inverse) futures or cross margin, and the venue answers such an order with "the data is not exist" and "basemode not supported", which named nothing a user could act on. The refusal now reads that the account must be switched to Advanced mode on Bitget.

## [1.25.1] - 2026-09-24

### Fixed

- Bitget returns monthly candles on every market — spot, USDT-M and inverse — where a monthly request previously succeeded with no bars. Monthly is not one of the connector's fixed-width intervals, and each Bitget reader sized its pages by bar width, so a month's page came out with no size at all. Months are now read as UTC calendar months (the same anchor Binance uses) by their own short path: spot in one request, since the venue returns every month a pair has traded; USDT-M and USDC-M from the history endpoint, which serves closed months, plus the recent endpoint for the month still forming; inverse perpetuals walking back from the requested end in windows inside the venue's 90-day limit until the first empty page before the listing. The result is cut to the requested range, starting from the month containing its start.

## [1.25.0] - 2026-09-24

### Added

- Bitget Reality stock tokens carry the ticker of the stock they track in a new optional `underlying` field on exchange info (`AAPL` for `rAAPL`, `T` for `rT`). It is set only for markets Bitget itself flags as Reality tokens, so consumers can look up a logo or company name without inferring the ticker from the shape of the symbol. Bitget's stock perpetuals already use the plain ticker and carry no `underlying`.

## [1.24.1] - 2026-09-24

### Fixed

- Bitget inverse (coin-margined) perpetuals return candle history at 4-hour, daily and weekly bars over long ranges. Their candles come from the venue's unified-account market endpoint, which, like the classic futures one, refuses any window wider than about 90 days — but the reader sized each page by bar count alone (1000 bars), so every page at 4 hours and wider was refused. Weekly charts came back empty, and a daily range could not be read or back-filled beyond the few days already stored. Pages are now bounded by the 90-day window as well, the reader walks the whole requested range instead of stopping at the first short page (a window-limited page is short by design, and so is every page before a pair's listing), and bars repeated across a page boundary are removed.

## [1.24.0] - 2026-09-24

### Added

- Bitget Unified Trading Accounts in multi-assets mode report their pooled margin. In that mode every coin in the wallet margins every contract, inverse ones included, so an account holding only USDT can open an inverse (coin-margined) perpetual — but the platform still expected such a contract to be funded in its own coin and refused the order before it reached the venue. The connector now answers the pooled-margin request for these accounts with the USD still available to new positions (effective equity less the initial margin already required), which lets the platform check an inverse order against the whole wallet. Single-asset and isolated-level unified accounts, classic accounts and spot are unchanged and still answer that they have no pool.

## [1.23.4] - 2026-09-24

### Fixed

- An inverse perpetual's filled quantity is read correctly on contracts priced under a dollar. The venue reports a filled order's traded quantity and traded value as the same figure — both in contracts — and the connector inferred the unit from which currency the two agreed in. Above a dollar that inference happened to land on the right answer; below one it read the contracts as the coin itself, reporting a fill at a fraction of its real size. The venue's behaviour on live fills is now the rule.

## [1.23.3] - 2026-09-23

### Fixed

- Bitget candle history no longer loses a bar at every page boundary. A range wider than one venue page is read in several requests, and each request started one bar after the previous one ended — but none of Bitget's three candle endpoints ends its window where that assumed. The futures history endpoint and the spot history endpoint both stop one bar short of the requested end, and the recent spot endpoint starts one bar after the requested start, so a bar fell between every pair of consecutive pages, and two fell across the single point in a long spot range where the reader switches from the history endpoint to the recent one. Nothing reported a fault: the read succeeded and the series looked plausible, so a chart, a backtest, an indicator warm-up or an archive backfill over a long range was quietly computed on an incomplete series. At the bar widths that are read at a finer width and merged — 8-hour everywhere, and 2-hour, 3-minute and weekly on spot — there was no gap to notice at all, because a bar missing from the finer series does not leave a hole in the merged one, it silently changes that merged bar's open, high, low, close and volume. The damage grew with the number of boundaries a range crossed, so it was largest at the daily and weekly widths, whose pages are the narrowest relative to the range. Each page now begins where the previous one ended, which for the futures reader cannot double-count because its window excludes its own end, and for the spot reader overlaps by at most two bars, which the existing de-duplication already removes. The deliberate reach past the requested end that carries the in-progress candle is unchanged, as are the page-size limits and the merging of widths the venue does not serve natively.

## [1.23.2] - 2026-09-23

### Fixed

- Bitget futures candles are returned at daily and weekly bars over ranges longer than about three months, where the request previously came back empty. Bitget's futures candle history limits a request two ways — at most 200 bars, and a window no wider than about 90 days whatever the bar size — and the reader sized each page by bar count alone. Two hundred bars is inside 90 days at every width up to 4 hours, so those were unaffected; at daily bars a page asked for 200 days and at weekly bars for 1400 days, so every page was refused and the whole read failed with the venue's parameter error, reaching a chart or a backtest as an absence of history rather than as a fault. A page is now bounded by whichever of the two limits binds first, with the 90-day figure recorded as a measured constant, and the reader walks the requested range to its end instead of counting pages in bars — a span-limited page carries fewer bars than that arithmetic assumed, so counting them would have truncated the series silently instead. Ranges still reach as far back as the venue serves; no floor on the start of a range is reintroduced, and widths of 8 hours and below are untouched.

## [1.23.1] - 2026-09-22

### Fixed

- Bitget candles are returned at the bar width that was asked for. Three widths were quietly answered with a different one: a request for 8-hour bars came back as 6-hour bars on every Bitget product line, and on spot and USDT/USDC futures a request for 2-hour bars came back as 1-hour bars and 3-minute bars as 1-minute bars. Each was answered successfully, carrying the venue's own timestamps, so an 8-hour series was not even aligned to 8 hours and nothing downstream could tell it was the wrong series — an indicator or a backtest configured at one timeframe was calculated on another. Bitget serves 3-minute bars natively on all three lines and 2-hour bars natively on the two futures lines, so those are now requested directly; the two widths it has no granularity for at all (8-hour everywhere, 2-hour on spot) are read at the nearest finer width it does serve and merged into the requested one, which is exact because each divides the other evenly and both open on the same UTC boundaries. Merging also repairs the paging of long ranges at those widths: the reader advanced its cursor by the width it had asked for while the venue was sending a narrower one, so a multi-page range came back with a gap after every page. Reality tokens already worked this way and are unchanged, as is every other exchange.

## [1.23.0] - 2026-09-21

### Added

- Kraken spot orders can be cancelled and placed in bulk, so a group of orders on one pair is no longer paced one at a time by Kraken's per-key request budget. Kraken counts a request, not the orders in it, and allows up to 50 cancellations or 15 placements per request; the connector previously spent two requests per order — one to identify it and one to act — against a budget of 20 requests that refills one request every two seconds, so after the first few every further order waited seconds for its turn. The new bulk cancel reports only the orders it observed the venue cancel, each as the order it really was, and leaves anything it cannot vouch for to the existing one-at-a-time path, including orders that had already filled. The new bulk placement answers every order in the request individually: placed, with the order as the venue holds it, or refused, in the venue's own words. It is never sent twice — a request whose response is lost, or that fails without a worded refusal from the venue, is reported as having an unknown outcome rather than repeated, because repeating it would place the orders a second time — and an order the venue has accepted is always reported as placed, even when it has not yet appeared in a read-back. Both are Kraken spot only; every other exchange keeps the behaviour it has today.

## [1.22.2] - 2026-09-21

### Fixed

- Kraken spot balances now separate funds held by open orders. The balance was read from an endpoint that reports only the wallet total, so everything committed to resting orders came back as `free` with `locked: 0`. The extended balance endpoint is used instead: `locked` is the venue's hold and `free` is what it reports as tradable. Same API key permission as before.

## [1.22.1] - 2026-09-20

### Fixed

- An inverse perpetual's listing states a base step consumers can read. The venue rounds these contracts, not the coin, so the row carried no step at all — which reads downstream as "whole coins only" and would round an order of a fraction of a coin down to nothing.

## [1.22.0] - 2026-09-20

### Added

- Bitget's inverse perpetuals are listed and tradeable again. The venue moved them off the classic API onto its unified one, where they carry a `_CM` name and are sized in whole 1-USD contracts; the classic listing kept only the two quarterly delivery contracts, which is all a coin-margined connection could still see. The perpetuals are now listed from the unified API under the names they have always had, with their prices and candles read from there as well, and orders, positions, fees and leverage go through it. Quantities stay in the base coin on the platform's side of that boundary: an order converts to contracts on the way out, and a position or an order reads back in the base coin, taking the unit from whichever reading the venue's own figures agree with rather than from its documentation. They can only be traded from a Unified Trading Account, so a classic account is told that in those words instead of being told the symbol does not exist; the delivery contracts stay on the classic API.

### Fixed

- A coin-margined Unified Trading Account reports the balances it is actually margined in. The unified wallet was filtered to USDT and USDC for every futures product type, which is right for the linear ones and leaves an inverse account reporting nothing at all — inverse contracts are margined in the coin they are written on.

## [1.21.4] - 2026-09-20

### Fixed

- Bitget fee lookups on a Unified Trading Account now use the account's own rates. The per-pair lookup runs against the classic API, which a unified account refuses on every endpoint; each refusal was turned into a warning and replaced with the pair's publicly listed rate, so the connector calculated with public rates while the account was charged its own — and every listed pair cost one refused request. The refusal is now the fee call's own answer, which routes it to the unified API, where a single request per product line carries every pair's rate.
- A Bitget API key that is missing the unified account permissions now says what to change. Upgrading an account to Unified does not upgrade the keys it already has, and the venue's wording for the gap ("need uta manage read or uta manage write permissions") names permissions that are not labelled that way when editing a key. The connector now answers with the action instead: edit the key on Bitget and enable UTA management (read) and UTA trading.

## [1.21.3] - 2026-09-19

### Fixed

- A cancelled Kraken spot order is now reported as the order it actually was. Kraken's spot cancel reply says only how many orders it cancelled and nothing about them, so the connector filled in the rest itself — always a buy, always a limit, always at a price of zero, and always as having traded nothing. Those values were then written onto the stored order, so a cancelled sell order was recorded as a buy at no price, and a cancelled order that had already partly traded was recorded as having traded nothing at all. The connector now reports the order as it read it immediately before cancelling — its real price, side, type, size and the quantity it had traded — and looks the order up again after the cancel on the one path that had not read it first. When neither is possible it reports the cancellation without asserting anything it could not establish, leaving the stored order's own values in place.

## [1.21.2] - 2026-09-19

### Fixed

- Hyperliquid order lookups now report the fee under the same asset name the trading pair uses. The fee token on a Hyperliquid fill is the raw spot token name — `UAVAX` for a pair listed as `AVAX-USDC` — and was passed through unmapped, so a fee Hyperliquid took in the base asset was indistinguishable from a fee in an unrelated asset. It is now mapped with the same token table already used for pair names and balances.

## [1.21.1] - 2026-09-18

### Fixed

- Kraken order placements and cancellations are no longer paced more slowly than Kraken itself requires. Kraken meters an order call against two separate budgets — one for the account's API calls and one for the trading pair — and only sends the call when both allow it. The connector charged whichever budget had room even when the other one did not, and because a call that has to wait is asked again once the budget frees up, the same call was charged repeatedly for a request it had not yet sent. The two budgets are now spent together, and only when the call is actually sent, so a burst of orders on one pair — building a grid, or cancelling one after a deal closes — is spaced only as far apart as Kraken's own limits require.

## [1.21.0] - 2026-09-15

### Added

- Bitget Unified Trading Accounts are supported. Bitget runs two account systems, and an account in unified mode is refused by every endpoint of the classic API the connector used, so a unified account could not trade at all. The connector now checks which system each API key's account is in and sends that key's private calls — balances, orders, cancels, order status, open orders, fees, leverage, position mode, positions and key checks — to the matching API. Classic accounts are unaffected. Market data is shared by both systems and is unchanged.
- Bitget Reality stock tokens (tokenized US stocks such as rAAPL) are listed on Bitget spot, classed as stocks. Bitget only allows them to be traded from a Unified Trading Account; a classic account that picks one gets an explanation instead of an order attempt.

### Fixed

- Bitget spot candles for Reality stock tokens are served at every interval. Bitget only offers them at a few granularities, and its daily and weekly ones start at 16:00 UTC rather than midnight, so the connector reads the finest matching UTC-aligned granularity and combines it into the requested interval — days start at midnight UTC and weeks on Monday, as for every other pair. Previously the daily and weekly requests were rejected for these pairs.

### Known limitations

- Bitget COIN-M futures are not supported for Unified Trading Accounts. The unified COIN-M line is a separate product with different contract symbols and order sizing, so its orders are refused with an explanation rather than routed to it.

## [1.20.25] - 2026-09-12

### Fixed

- Private Kraken spot requests on one API key are now signed and sent one at a time. Kraken accepts a signed request only if its nonce is higher than the last one it accepted for that key, and it judges that when the request arrives. Requests signed a moment apart but sent together could arrive in the opposite order, so Kraken rejected the earlier ones as invalid nonces — and after enough of those it temporarily locks the key, which stops every bot trading on it until the lockout expires. A request that has not answered within ten seconds no longer holds up the requests behind it, requests on different keys still run side by side, and public requests are unaffected.
- A Kraken nonce rejection is now retried at most three times instead of ten. Each rejected attempt counts toward Kraken's temporary lockout, so the longer retry ladder could turn a short burst of rejections into a lockout.

## [1.20.22] - 2026-09-05

### Fixed

- Binance order numbers are now recorded exactly as the exchange issued them. Binance USDM order numbers have grown past the largest whole number JavaScript can hold precisely, so the connector was rounding the last few digits off every one it received — and because rounding is not reversible, several genuinely different orders ended up filed under the same number. Filled orders were affected, so fills, fees and profit could be attributed to the wrong order, and a cancel or a lookup addressed by that number could reach an order the platform never meant to touch. The connector now reads the order number from the exchange's reply without losing any digits, and sends it back to Binance unchanged. Order numbers small enough to be held precisely are handled exactly as before.

## [1.20.21] - 2026-09-05

### Fixed

- The Kraken connector now sends a short Gainium client order id to Kraken exactly as it is, instead of hashing it first. Kraken only accepts a client order id as a UUID or as free text of at most 18 characters; the previous id was 35 characters long, so it had to be encoded, and the identifier stored against the order was not the one Kraken held. Now the connector looks at the id it is given and picks the right lookup for it: a Kraken transaction id, a short id sent as-is, or an older long id that still goes through the previous encoding and its fallback. Orders placed before this change — including any placed while only one side of the update was live — continue to resolve, so nothing resting on a live account is lost.

## [1.20.20] - 2026-09-05

### Fixed

- Kraken spot orders are now addressed by Kraken's native `cl_ord_id` instead of
  a derived `userref`, so an order can finally be resolved and cancelled by the
  client order id it was placed with. The old encoding,
  `userref = parseInt(clientOrderId.substring(0, 8), 16)`, stops at the first
  non-hex character: every `D-*` Gainium id collapsed to 13, every `CMB-*` to
  12, and every `GRID-*` to `NaN` — sent to Kraken as `userref: null`, so grid
  orders carried no client identifier at all and never resolved, even one at a
  time. 1.20.19 stopped the resulting collision from resolving to an arbitrary
  order; this makes the lookup work. `submitOrder` now sends
  `cl_ord_id: sha256(clientOrderId).slice(0, 32)` (Kraken's short-UUID form —
  deterministic, so every call site recomputes it with nothing stored, and
  injective, so two client ids cannot collide) and drops `userref`, which is
  mutually exclusive with it on AddOrder. `getOrder` matches the `cl_ord_id`
  Kraken returns on each open-order row, and asks `getClosedOrders` to filter by
  it. Orders placed before this change carry only a `userref` and stay resting
  on live accounts until they drain, so the userref scan remains as a fallback —
  unchanged, ambiguity refusal and all — and now ignores rows carrying some
  other `cl_ord_id`. `cancelOrder` still resolves through `getOrder` and cancels
  by the venue txid rather than by `cl_ord_id` directly: the txid it reports
  back is copied onto the caller's order row, and that write is what left many
  Kraken txids each claimed by two order rows.

## [1.20.19] - 2026-09-05

### Fixed

- Kraken spot: a client-order-id lookup that matches several orders is now
  refused instead of resolving to an arbitrary one. Kraken has no
  client-order-id lookup, so `getOrder` encodes the id as
  `userref = parseInt(id.substring(0, 8), 16)` — which stops at the first
  non-hex char, collapsing every `D-*` Gainium id to userref 13 and every
  `CMB-*` to 12. Both userref scans returned the first entry that matched, so
  the answer was whichever Gainium order the account happened to list first,
  presented as an exact resolution. `cancelOrder` feeds that `orderId` straight
  to `cancelOrder({txid})`, so a cancel aimed at one order cancelled another,
  and the caller then stored the wrong txid on the order it holds. A userref
  match is not evidence of identity and is no longer treated as one: one
  candidate resolves as before, several are reported as an ambiguity worded so
  it can never be mistaken for the venue saying the order does not exist.

## [1.20.18] - 2026-09-03

### Fixed

- Binance errors whose response body carries no `msg` no longer render as the
  literal string `[object Object]`. The SDK's `parseException` throws a plain
  object, not an `Error`, and sets `message` from `response.data?.msg` — so any
  failure answered with a different JSON shape (proxy and CDN error pages, most
  visibly on the `.us` domain, which routes through the raw `getPrivate()` call)
  left `message` undefined and fell through to interpolating the parsed body
  object. That string became the connector's `reason` and travelled unchanged
  into the caller's user-visible error, so the only diagnostic the response
  carried was destroyed at the first hop.

  Both copies of the ladder — the `returnBad` override and `handleBinanceErrors`
  — now share one `describeBinanceError` helper. Strings pass through untouched
  so existing message matching is unaffected; non-strings go through
  `safeStringify`, never `JSON.stringify`, since a thrown exchange error has the
  failing request stapled to it. Covered by
  `src/exchange/exchanges/binance/describeBinanceError.spec.ts`.

## [1.20.16] - 2026-09-03

### Added

- CI now runs a real `npm test` (mocha) on every PR. The 17 `*.spec.ts`
  files under `src/` each ran as a standalone hand-rolled ts-node
  script before, with no test runner and nothing wiring them into CI —
  converted to real mocha `describe`/`it`, 329 assertions, verified
  against a captured baseline for zero drift.

## [1.20.15] - 2026-08-31

### Fixed

- OKX spot orders now pick their trade mode from the account mode instead of always sending `cash`. `cash` is valid only in OKX's Spot and Futures account modes — in Multi-currency margin and Portfolio margin the spot book belongs to the unified margin account and orders must be `cross`, so every order from an account in one of those modes was rejected with "Parameter tdMode error" and the bot could not trade at all. The account mode is read from `account/config` and cached briefly, and an unreadable config still falls back to `cash`.

## [1.20.14] - 2026-08-31

### Fixed

- **Binance spot, USD-M and COIN-M shared ONE raw-request budget, so each throttled the others for no venue reason.** `addRawSpotRequest`, `addRawUsdmRequest` and `addRawCoinmRequest` were three byte-identical functions mutating the same module-level `rawCount`/`rawLastTime` pair, behind the same global mutex key. Futures traffic therefore consumed spot's allowance and reset spot's window, and vice versa — while Binance meters the three as what they are: separate hosts (`api`/`fapi`/`dapi.binance.com`) with separate limits. Each family now has its own counter and window, and the mutex key is scoped per family too (one global lock over three independent counters serialised spot behind futures while protecting nothing). The refund path that hands a slot back when the weight budget parks a call now credits the family that took it, rather than whichever counter happened to be shared.

  **No per-host ceiling changes.** Binance meters per IP *and* per host — `api`, `fapi` and `dapi` are separate services with separate limiters, and no Binance limit is measured against the sum across them ("the limits on the API are based on the IPs, not the API keys"). Spot's raw ceiling was 1800/min before this change and is 1800/min after; so is each futures host's. What changes is only that a family can now reach its own allowance instead of having it consumed by the other two, so worst-case exposure to any single Binance rate limiter is unchanged. `rawLimit` itself is deliberately left at 1800 — this counter is a backstop against a runaway request loop, not a model of the venue, and the weight budget remains the binding constraint by design:

  | host | Binance REQUEST_WEIGHT | Binance RAW_REQUESTS | our weight cap | our raw cap | binds first |
  |---|---|---|---|---|---|
  | spot `api` | 6000/min | 300,000 / 5 min | 4500/min | 1800/min | weight |
  | usdm `fapi` | 2400/min | *none published* | 2000/min | 1800/min | weight |
  | coinm `dapi` | 2400/min | *none published* | 2000/min | 1800/min | weight |

  For USD-M that ordering is exact: 2000 × 0.85 read reserve ÷ 1.2 multiplier = 1416 reads, against a raw ceiling of 1530. Raising `rawLimit` is a separate decision from fixing the sharing and is deliberately not taken here — note only that the old shared 1800 was ~3% of spot's real raw ceiling, and was additionally charged against two hosts that publish no raw limit at all.

  Not changed, but worth recording: `addWeightUS` never calls the raw counter, so `binanceUS` has no raw backstop of any kind. Left alone rather than invented.

## [1.20.13] - 2026-08-31

### Added

- **`getOrdersBatch` — resolve up to 50 Kraken spot orders in one venue call**, on a new optional `Exchange` method (`POST /orders/batch`). Kraken paces private REST per API key at 20 tokens decaying 0.5/s, and main-app's reconcile pass is a strictly serial `for (…) await getOrder(o)`, so a bot's pass arrives as a burst that drains the bucket in seconds and then parks everything behind it — the user's own `openOrder` included — for the ~2.1s the refusal formula returns. In the field the average Kraken load sits at a small fraction of the budget, but a handful of bursts carry most of the calls — the largest many times over the budget — and a large share of Kraken order placements end up queued, `openOrder` most of all. Kraken itself never rate-limited us — the throttle was entirely self-inflicted by the burst shape. QueryOrders costs the same one token for fifty txids as for one, so such a burst collapses to a handful of calls.
- The default implementation **declines** rather than looping `getOrder`. A loop would cost the caller exactly what its own loop costs while pinning every call to the single connector instance that received the batch — strictly worse on a venue whose budget is per instance (Binance). Declining keeps every venue without a real batch lookup byte-for-byte on today's path, and leaves the caller's per-order fallback as the only behaviour that runs for them. Only txids are batched: QueryOrders resolves by txid, and the userref path is the ambiguous one every Gainium client id collides on. Kraken Futures keeps the per-order path — `getOrderStatus` already takes `cliOrdIds: string[]`, but its not-found fallback is per order, and half-batching it would be worse than not.

### Fixed

- **A rate-limited Kraken call was sent having taken no token at all.** `checkLimits` asked the budget once, slept for whatever wait it was quoted, and then proceeded without re-asking — but the limiter deliberately does not charge a call it refuses, so every deferred call went to the venue uncounted. The local model was therefore least accurate exactly under load, when it is load-bearing, and it drifted in the direction that produces `EAPI:Rate limit exceeded` with local headroom to spare. It now re-asks after each wait and only proceeds once the budget admits it, bounded at three attempts so a saturated account cannot hold a connector slot open; after the ceiling the call proceeds as it always did, so no new failure mode.
- **`getClosedOrders` skipped the limiter entirely and was billed at half rate.** The closed-orders fallback in spot `getOrder` — the path taken for every order that is no longer open, i.e. every fill — made a live Kraken call without ever calling `checkLimits`, and `getClosedOrders` is one of Kraken's history endpoints, which it bills at 2 rather than 1. It is now charged, at the heavy cost.

## [1.20.12] - 2026-08-31

### Fixed

- **Coinbase key verification no longer destroys the reason it failed.**
  `getApiPermission` ended in `.catch(() => returnGood(false))`, reporting every
  failure as a SUCCESSFUL "no permission" — `{"status":"OK","data":false,
  "reason":null}` — for a wrong key type, a bad signature, an IP block and a
  revoked key alike. Coinbase was the only venue whose verification told
  main-app literally nothing, and it was the largest verification-failure
  bucket in the field, affecting several users, some of them retrying
  repeatedly. Because the evidence was discarded here, no amount of
  message handling downstream could recover it. The verdict is unchanged — a
  rejection still means "cannot use this key", so no caller's decision moves —
  only the reason now survives. An authenticated key that simply sees no
  portfolios still reports `ok/false`, which is a real answer and stays
  distinct from a rejection.
- The surfaced message is redacted and capped. Coinbase's SDK staples the
  signed request onto its errors, so the payload goes through `safeStringify`
  (verified against an error carrying `apiKey`, a PEM `apiSecret`,
  `CB-ACCESS-KEY` and `CB-ACCESS-SIGN` — all four blanked) and is truncated at
  300 characters, because this string now reaches a user-facing message in
  main-app rather than only a log line.

## [1.20.11] - 2026-08-30

### Fixed

- **Binance order placement was queued behind background reads and could only go out in the first ~10s of each minute.** The per-minute weight/raw budgets are one undifferentiated pool, and a request that exhausts them is not dropped but PARKED until `weightFrame - (time % weightFrame)` — the top of the next minute, which is when Binance itself resets the counter. Reads vastly outnumber order calls: in the field the great majority of parked Binance calls were `getOrder`, with only a small fraction `openOrder`. The fresh budget was therefore consumed within seconds of every rollover, so binanceUsdm grid bots could only place between second 0 and ~10 of a minute — a filled grid level waited up to 3 minutes for its replacement order, with that price level absent from the book meanwhile. Order placement and cancellation now spend against the full budget while everything else stops at 85% of it, on all four Binance domains and on the shared raw-request counter (which is the one that binds first on spot). Nothing raises the total sent to Binance.
- **A parked request still consumed budget.** The counters were incremented before the ceiling check and never rolled back on refusal, so they measured ATTEMPTS rather than what was actually sent: every parked attempt inflated the window further, holding it shut longer than the venue does and publishing a usage figure above 1.0 on the `exchangeLimits` channel exchange-balancer routes by (a usage figure well above the 1.0 scale). The raw slot was already handed back here; the weight now is too.

## [1.20.10] - 2026-08-28

### Fixed

- **The pair-scoped fee lookup made the hourly fee sweep longer than its own period.** 1.20.4 asked TradeVolume about every pair in 50-pair chunks — 33 calls per account. Kraken paces private REST per API KEY (counter ~15-20, decay ~0.5/s), so that is ~66s per account and, across every Kraken connection, far longer than the sweep's own period: passes overlapped, and accounts late in the iteration stopped being refreshed at all. It was invisible until the lockout fix, because before that TradeVolume failed FAST and never paid the pacing cost. Kraken bills per published SCHEDULE rather than per pair — an account collapses to 3-5 distinct rates across all ~1614 pairs — so the lookup now probes ONE representative pair per published fee class and applies the venue's answer to that class, 1 call per account instead of 33 (minutes instead of the best part of an hour). The grouping key is Kraken's own published ladder, so two pairs share a probe only where Kraken itself puts them on the same schedule.

## [1.20.9] - 2026-08-28

### Fixed

- **A Kraken `EGeneral:Temporary lockout` was retried, which extends the lockout.** It sat on the generic ladder — 10 attempts at 1s->10s, ~74s of hammering — and because the ramp is per-request state that resets on every new call, each caller kept starting a fresh one. Since the connector's ladder multiplies with main-app's own unknown-order ladder, single order ids were driven 20-90 `getOrder` calls deep, ~15x the caller's ceiling, producing repeated lockout episodes. A lockout is the one retryable-looking class where every attempt makes the penalty worse, so it now gets zero attempts and surfaces immediately; the caller's own loop retries later, by which point the lockout has expired on its own. Rate limits and provider outages keep their existing paced 3, ordinary transients keep the full ladder.
- `getSpotOrderByTxid` no longer swallows a lockout or rate-limit rejection. Its `catch` returned null for every failure, which sends the caller down the userref fallback — a SECOND request to the account Kraken has just told us to stop calling, doubling the load at the only moment it must not. Those two classes now rethrow so the caller backs off; everything else still falls back as before.

## [1.20.8] - 2026-08-27

### Added

- **Every remaining venue now records the fee it actually charged**, extending the Kraken capture in 1.20.6 to Binance, Bybit, OKX, KuCoin, Bitget, Coinbase and Hyperliquid. `CommonOrder` gains `feeBreakdown` alongside the existing `feePaid` / `feeSide` / `feeAsset`; all four are optional and additive, so the platform's most load-bearing contract is unchanged for every existing consumer. Each venue is read from its OWN field, never computed as `qty * price * rate` — which is the estimate this replaces: Bybit `cumExecFee` (with `cumFeeDetail` preferred whenever Bybit sends the currency map), OKX `fee` + `feeCcy`, KuCoin `fee` + `feeCurrency` (per-fill when fills were fetched), Bitget futures `fee` settled in `marginCoin` and Bitget spot's `feeDetail` blob, Coinbase `total_fees`, Hyperliquid's per-fill `fee` + `feeToken`, and Binance's `fills[].commission` + `commissionAsset`.
- **Binance spot placement now asks for the `FULL` response instead of `RESULT`.** `fills[]` — the only order-scoped place Binance states a commission — appears only on `FULL`, and Binance charges the same request weight for `ACK`, `RESULT` and `FULL`, so this observation was always free and simply never requested. `CommonOrder.fills` is populated from it as well, having previously been hard-coded to `[]`.

### Notes

- Three shapes of "which asset" are carried, because the venues genuinely differ and none of it is safe to assume. `feeAsset` holds the venue's own ticker (which may be neither side of the pair — BNB on Binance, BGB on Bitget, KCS on KuCoin). `feeSide` names a side of the pair for the venues that answer that way instead: Kraken via `oflags`, Coinbase (which settles every fee in quote and so has no currency field), and Bybit derivatives (settle coin: quote for linear, base for inverse) and spot (the asset received — base on a buy, quote on a sell). `feeBreakdown` carries the legs when one order was charged in more than one currency, and `feePaid` is deliberately left unset there so a consumer reading only `feePaid` cannot mistake one leg for the whole cost.
- **A fee that cannot be observed is omitted, never reported as `0`.** A zero would tell the caller the fill was free and would replace a roughly-right estimate with a definitely-wrong observation; an absent field leaves `deal.commission`'s estimate in force. Negative venue figures (OKX, Bitget and Hyperliquid report a charge as negative) are normalised to the magnitude of the cost.
- **Binance futures report no fee here on purpose.** Neither the placement response nor `GET /fapi/v1/order` carries a commission field at all; the fee arrives on the `ORDER_TRADE_UPDATE` user-stream event, which already reaches main-app, so capturing it belongs there rather than behind an extra weighted `userTrades` request per order.
- Covered by two standalone ts-node checks (this repo has no test runner): `src/exchange/helpers/orderFee.spec.ts` for the normalisation rules, and `src/exchange/exchanges/venue-fee-capture.spec.ts` for each venue's mapper against a payload shaped the way that venue sends it.

## [1.20.7] - 2026-08-27

### Added

- `UserFee.source` (`'venue' | 'ladder'`, optional/additive) says whether a rate is what the exchange reported for THIS account or the published schedule's entry rung we fell back to. A degraded lookup was previously invisible: the fallback returns a plausible number with `status: OK`, so a stale rate was written to the user's fees with nothing logged. The connector cannot name the account — `AuthData` carries credentials only, no userId or uuid — so it now also stamps its TradeVolume warnings with the account's key fingerprint (a djb2 hash, never the key), and main-app's fee sweep logs the user and connection whenever it receives `ladder` rates.

## [1.20.6] - 2026-08-27

### Added

- **The fee Kraken actually charged is now recorded on the order** (`feePaid` + `feeSide` on `CommonOrder`, both optional and additive). Kraken returns `fee` and `oflags` on every `QueryOrders` / open-orders / closed-orders payload — fields the connector already fetched on every Kraken spot order lookup and discarded. `deal.commission` has always been an ESTIMATE (`qty * price * storedFeeRate`), and an estimate is only as good as the stored rate, and Kraken accounts are routinely found carrying a rate matching no tier in Kraken's live schedule (the public `AssetPairs` ladder is stale — its first rung 0.40%/0.25% is not a real tier; Kraken's actual Tier 1 is 0.80%/0.40%), so the commission booked for them can be about half the true cost. An observed fee cannot go stale that way. `feeSide` carries which side of the pair the fee came out of, taken from the `oflags` Kraken echoes rather than assumed — its defaults are asymmetric (`fciq`/quote on a buy, `fcib`/base on a sell) and we set no flag when placing. A fee we cannot observe is omitted entirely, so the existing estimate stays in force and a missing fee never books as zero cost.

## [1.20.5] - 2026-08-27

### Changed

- Dropped the client-side ladder-by-volume tier placement 1.20.3 introduced. The pair-scoped `TradeVolume` answer IS the account's rate — Kraken does the tier arithmetic — so re-deriving the rung from the 30-day volume duplicated venue logic for one narrow fallback case (a failed chunk while a pairless call worked) and could drift from Kraken's own math. Resolution is now: exact per-pair rate from Kraken, else the published ladder's first rung (the pre-1.20.3 behaviour).

## [1.20.4] - 2026-08-27

### Fixed

- **A negotiated Kraken rate was still invisible to the hourly fee sweep.** 1.20.3 placed each account on the PUBLISHED ladder by its 30-day volume — right for tiered accounts, but a negotiated rate exists on no ladder: an account on a negotiated rate can pay a fraction of what the ladder's entry rung of 0.40%/0.25% says it should. Kraken only reveals the real rate on PAIR-SCOPED `TradeVolume` calls, so `getAllUserFees` now batches the pair list through it (~50 pairs per call, ~14 calls per account per sweep, result cached 10 minutes) and the ladder remains the fallback for anything the batch cannot answer — a failed chunk, tokenized pairs (excluded on purpose so an asset-class refusal cannot poison 50 crypto pairs), or missing credentials. A zero fee (0.00% maker) is preserved as a real rate, not mistaken for missing.
- The TradeVolume-failure warning now logs Kraken's actual error. The SDK wraps a Kraken-level rejection (HTTP 200 + non-empty `error`) as `{message: statusText, body}`, so the fallback line logged literally "OK" — the real reason ("EGeneral:Permission denied", …) lives in `body.error` and is now what gets printed.

## [1.20.3] - 2026-08-27

### Fixed

- **Kraken spot fees were the published lowest-volume tier for every account, never the account's own.** `getUserFees` / `getAllUserFees` read `fees[0]` off the PUBLIC `AssetPairs` ladder — its own comment said "first tier (highest fee for lowest volume)" — so every Kraken user on the platform traded against 0.40% taker / 0.25% maker regardless of their 30-day volume or a negotiated rate, and the private `TradeVolume` endpoint was never called. This is not a display number: main-app grosses a spot LONG base order up by `1 + taker` before sending it (`dcaHelper` `feeFactor`) and sizes take-profit quantity and price displacement against the same figure, so a user on a better tier silently bought more than they configured — a base order went to the wire carrying 0.4% more notional than configured. The account's schedule now comes from `TradeVolume`: a pair-scoped call returns that pair's own rate (authoritative even for a negotiated one), and a single pairless call returns the 30-day volume, which places the account on the published ladder for every pair at once. Every failure path — no credentials, missing permission, a transient error — falls back to the ladder's first rung, i.e. byte-for-byte the old behaviour, so a `TradeVolume` hiccup can never surface as a failed fee fetch and start tripping main-app's `feeAuthDisabled` key-disabling backoff. Result cached for 10 minutes per account so the hourly fee sweep costs one extra private call per Kraken account. Kraken **futures** (`krakenUsdm`) still returns its hardcoded 0.02%/0.05% defaults and is unchanged.

## [1.20.2] - 2026-08-26

### Fixed

- **Hyperliquid `cummulativeQuoteQty` was the REMAINING notional, not the executed one.** HL reports `sz` on a resting order as the size still open, and `convertOrder` priced the quote off it (`limitPx * sz`): an untouched open order reported its full notional as executed, a fully filled one reported 0, and a canceled partially-filled TP reported the remainder's notional against a tiny `executedQty`. main-app derives the booked price as `cummulativeQuoteQty / executedQty`, so a DCA deal whose take-profit was canceled part-filled by a restart could be closed at a phantom price orders of magnitude above the real one and book a large fictitious profit. Quote is now `(origSz - sz) * price`, the fills-based price lookup also runs for canceled orders that carry partial fills, and a filled MARKET order without a fills price reports 0 rather than its slippage-padded IOC request price. Pinned by `convert-order-executed-quote.spec.ts`.

## [1.20.1] - 2026-08-25

### Fixed

- **Binance's constructor was two slots short of the positional tail the factory passes**, so every argument after `_environment` landed one place too early: `_code` was receiving `keysType` (always undefined) and `_subaccount` was receiving the broker code. Harmless until something actually read `_code` — `getReferralStatus` did, and answered `supported: false` for every account because the agent code was empty. The unused `_keysType` / `_okxSource` parameters are now declared so the slots line up, matching bybit and kraken.

## [1.20.0] - 2026-08-25

### Added

- `getReferralStatus()`, `setReferralCustomerId()` and `getTraderSummary()` on the exchange interface, implemented for Binance and defaulting to "not supported" everywhere else. `getReferralStatus` is signed with the **user's** credentials and answers whether that account earns broker commission: it needs BOTH `isNewUser` (the account registered after we joined the program — fixed at their signup) and `rebateWorking` (not bound to another referral, below VIP 3 — can change over time). `supported: false` means the venue has no such API and must be read as "no opinion", never as "not earning". Note the apiReferral endpoints want the BARE agent code, not the `x-`-prefixed `newClientOrderId` form, which they reject with `-9000 AgentCode is not exist`.
- `setReferralCustomerId()` registers an id for the credentials so the broker-side per-trader report is keyed by something joinable. Without it the venue reports a masked email address, which cannot be matched to a user.

### Fixed

- **Binance futures rebate reads returned a 403 HTML page instead of data.** `getRebateOverview` passed `/fapi/v1/apiReferral/rebateVol` with a leading slash, and the client joins base + endpoint with `/` — producing `https://fapi.binance.com//fapi/v1/...`. The CDN in front of Binance rejects the doubled slash with a 403 HTML error page rather than a Binance error code, so it never looked like an API failure. Verified against the live API: the same request without the leading slash returns data.
- A COIN-M instance had no `usdmClient`, so `getRebateOverview` threw on `undefined.getPrivate`. Every apiReferral read lives on `fapi` and selects the market with `type` (1 = USD-M, 2 = COIN-M) — there is no working `dapi` equivalent — so the USD-M client is now built for COIN-M instances too.

## [1.19.15] - 2026-08-24

### Fixed

- **Funding history for OKX Europe X-Perps asked OKX for an instrument that doesn't exist.** `getFundingRateHistory` called `ensureXperpMap()` without the symbol hint, and that guard bails out unless the instance is EU-perp (`okxSource=my` + futures) *or* the hint says the symbol is an X-Perp. main-app's hourly funding cron builds the exchange with `choose('', '')` — a keyless instance, so `okxSource` is never set and `isEuPerp` is false — so the map stayed empty and `updateSymbol` handed OKX the bare instFamily (`SOL-USD_UM_XPERP`) instead of the live instId (`SOL-USD_UM_XPERP-310404`). OKX answered `51001 Instrument ID … doesn't exist` every hour, and no funding event was published for that symbol at all. This surfaced as repeated identical hourly failures for `SOL-USD_UM_XPERP`, and the same shape on `XRP-USD_UM_XPERP` — it is every X-Perp symbol that holds a position, not one poisoned registry entry. Passing the hint (as `getNewCandles`, `getHistoricCandles` and `futures_changeLeverage` already do) populates the map from the global keyless rail, which does serve these instruments — the same rail `getXperpTickers` relies on for anonymous price lists.

## [1.19.14] - 2026-08-22

### Fixed

- **Kraken Futures positions reported a hardcoded leverage of 1.** Kraken's position payload carries no leverage — it is a per-contract account preference — and `futures_convertPosition` filled in `leverage: '1', isolated: false`. The bot engine's pre-start check compares that with the bot's own leverage, so every Kraken futures bot above 1x refused to start into an existing position with "Leverage in active position is 1, but in settings 2" (users worked around it by dropping their bots to 1x). `futures_getPositions` now reads the account's leverage preferences once (`GET /derivatives/api/v3/leveragepreferences`) and labels each position with its isolated `maxLeverage`; a contract with no preference is cross (`leverage: '0', isolated: false`), and a failed read leaves leverage `'0'` as well — "not an isolated leverage", which consumers must not compare (main-app core 1.52.8 treats 0 as unknown).

## [1.19.13] - 2026-08-21

### Fixed

- OKX Europe X-Perps are now USDC-quoted. OKX reports their settlement currency as the unified-margin label "USD", which no EU account holds, so every X-Perp pair failed the balance check and bots could never open a deal.

## [Unreleased]

### Fixed

- **Users could not connect an OKX account at all: verification turned one click into a burst of identical calls to a per-UserID rate-limited endpoint, then backed off for longer than the caller's whole budget.** An `addExchange` for "OKX SPOT & Futures" issues the spot and futures verify probes concurrently; each goes out `sendtoall`, which the balancer fans that out concurrently and then awaits with `Promise.all`; and inside each instance `withPermissions` races `getApiPermission()` against `getKeyPermissions()` — which on OKX are **the same** `GET /api/v5/account/config`. Two legs, fanned out, times two calls is a burst of requests in one second against a limit OKX applies per **UserID**, not per IP, so spreading them across addresses does not help. The local `checkLimits` guard cannot see any of it: it is per-process, and `getKeyPermissions()` bypassed it entirely. OKX answers the excess with `50011`, and the retry ladder was `(attempts + 1) * 10000` — a **20 second** first sleep, against a rate-limit window measured in seconds and inside main-app's 30s `VERIFY_TIMEOUT_MS`. Because the balancer waits for every leg, **one** throttled leg was enough to blow the entire add; the user saw "The exchange did not respond in time" and had no way through. Two changes, either of which would help and which together remove the failure: `account/config` reads now share their **in-flight** promise, so concurrent callers on one client cost one request instead of two (a settled promise is never reused — account config is mutable and long-lived bot clients must keep reading it fresh); and the `50011` backoff is now jittered exponential, 1s -> 2s -> 4s -> 8s capped, randomised over [0.5x, 1.5x]. The jitter is load-bearing rather than cosmetic: the fan-out legs are issued and throttled in the same millisecond, so a deterministic ladder had every leg choose an identical 20 000ms, wake together and collide again — the same lockstep pathology as the earlier Kraken nonce collision. Every failed add carried the same `OKX Too many requests sleep 20s, getApiPermission` fingerprint: probes throttled, escalating to a 30s sleep, and the caller giving up just past its 30s budget. Self-hosted installs were never affected — a single connector makes two calls and stays under the limit. Note `sendtoall` is deliberately left in place on verify: the balancer floats successful legs to the front of its result sort, so verification passes if **any** leg succeeds, which is what makes partially-whitelisted keys work at all. Verified against the real class with a stubbed transport — concurrent probes drop 2 requests to 1, a sequential follow-up still re-requests, a single `50011` recovers in ~0.6s instead of 20.0s, and identically-throttled legs pick distinct backoffs instead of one shared 20 000ms; all five checks fail on the pre-fix code.

- **A Coinbase connection the venue rejects made the whole portfolio refresh take ~19 seconds.** `handleCoinbaseErrors` classified a 401 `Unauthorized` as retryable and ran the full `retry = 10` ladder at a flat 2s sleep, so a revoked / expired / wrong-type key cost ~18 000ms of pure waiting before returning the same `NOTOK / Unauthorized` it could have returned immediately — 10 rejected requests at Coinbase for every one the platform needed to make, and a `Coinbase Unauthorized wait 2000s` line for each. What that costs the user is not on this service: main-app's `updateUserBalance` refreshes EVERY stored connection on a portfolio refresh and its worker pool waits for all of them, so ONE dead Coinbase connection set the wall clock of the entire `updateBalance` GraphQL resolver. A 401 is the venue's verdict on the credentials, not a blip, so it now reports after a SINGLE re-try (the shape `internalTimeout` already uses) — ~2s instead of ~18s. Every other retryable Coinbase signature keeps its existing ladder; a valid key is untouched. Covered by `unauthorized-retry.spec.ts` (run by hand — these specs have no runner in CI).

- **A Kraken Futures order the venue no longer had was reported as resting on the book, so it could never be cleared.** `getOrderStatus` answers about orders that are open, or were filled or cancelled in the last 5 seconds — but for an id outside that window Kraken still returns an *element*, one that carries no usable `status`. `getOrder` passed it through as `orderInfo.status || 'NEW'`, turning "we do not know this order" into the one answer that means the opposite. What that costs is a permanent phantom: main-app cancels the order, Kraken answers `notFound`, the cancel surfaces as `Unknown order`, and `_handleUnknownOrder` re-reads the order here — and is told `NEW`. Because that is a *successful* read, main-app clears its `canceledMap` retry counter every pass, so the 5-attempt force-cancel written for exactly this case is never reached. The order can therefore sit at `NEW` in the database indefinitely, re-attempting the cancel and holding a dead grid level, with an `Unknown order` error line on the connector each time. A status element is now only trusted when it carries a status Kraken documents for a real order; anything else falls through to the existing `getOrderEvents` lookup, which either resolves the true outcome (a phantom whose cancellation is in history now reconciles straight to CANCELED) or fails and lets main-app reconcile — the path already proven on combo-grid orders. Nothing here asserts a cancel the venue did not state, so the 1.19.9 fill-race guarantee is untouched. `mapOrderStatus`'s unknown → `NEW` default is deliberately left alone: it is shared with the spot paths and is not in evidence. Covered by `phantom-order-status.spec.ts` (run by hand — these specs have no runner in CI).
- **Kraken Futures orders were recorded at the price we asked for rather than the price the venue charged, and nothing said so.** `futures_getAvgFillPrice` — the only thing standing between a Kraken futures fill and being booked at its limit price — ended in a bare `catch { return null }`. Every failure looked identical to "this order has no fills yet", so a key that is permanently refused the fills endpoint degraded exactly like a one-off rate limit, forever, invisibly. Three things change:
  - **The execution price now comes from the order-placement response**, where Kraken has been stating it all along. A submit answers with `sendStatus.orderEvents` containing `EXECUTION` entries carrying an exact price and amount per fill; the connector discarded them and re-fetched the order instead, and the re-fetch's only price source is `getOrderStatus`, which exposes the **limit** price and nothing else. For a MARKET order that means the recorded price was the price we requested, with all slippage erased — the fill could walk the book arbitrarily far and the record would not move. The events are free, exact, in the same round trip, and need no extra key permission, so they are now the primary source and the fills endpoint is only a fallback. Measured against recorded history this is where essentially all of the mispricing sat: limit orders were already right (a resting limit fills at its limit), market orders were not.
  - **A permanent failure is no longer indistinguishable from a transient one.** Kraken refuses a key that lacks the query-trades permission with `{result:'error', error:'authenticationError'}` at **HTTP 200**, so it cannot be recognised by status code; the history endpoints refuse with a transport 401. Those are now classified as permanent and logged at `error` stating plainly that orders for that key are being recorded at their limit price, while rate limits, timeouts and 5xx stay a quiet `warn`. Both are rate-limited to once an hour per key so a busy account cannot bury the signal — which is what the previous silence amounted to. The API key is never logged, only a short non-reversible fingerprint, and the reason goes through `safeStringify` because Kraken SDK error objects can carry live credentials. A lookup that simply found no matching fill is still not an error and is not logged: `getFills()` returns the most recent page, so an older fill legitimately is not in it.
  - Order recording still never fails over a price refinement — the fallback to the limit price is retained deliberately, it is just no longer silent.
- **Corrects the record set by 1.19.8.** That entry stated Kraken refuses the fills endpoint "for the API keys our users grant" and that `/accountFills` therefore "returns NOTOK for most accounts". That generalised from a very small sample and is wrong: `futures_getAvgFillPrice` calls the very same endpoint with the same credentials from inside this connector, and recorded order history from before that measurement carries — on many accounts, over a long window — an average fill price that only that call can produce. The endpoint authenticates routinely for the large majority of accounts. Why those accounts refused is still unexplained; a granular per-key permission remains the likeliest reason, it is simply not universal. The comment on `getAccountFills` has been rewritten accordingly. The decision to remove the unverified executions-history fallback stands — it never once executed.

### Added

- `futures_readExecutionPrice()` — pure, shared reader turning a batch of Kraken order events into a size-weighted average execution price and total quantity, returning "nothing executed" rather than a price when the batch carries no `EXECUTION` (so a resting limit order can never be overwritten with an invented fill). The cancel path's inline copy of this logic now delegates to it. Covered by `fill-price.spec.ts` alongside the permanent-vs-transient failure classifier; `cancel-verdict.spec.ts` still passes unchanged. Note these specs have **no runner in CI** and must be run by hand.
- `GET /accountFills` documents that Kraken refuses it for the API keys our users grant: `/derivatives/api/v3/fills` answers `authenticationError` and `api/history/v3/executions` answers HTTP 401, on unrelated accounts, while `/derivatives/api/v3/accounts` authenticates fine on the same keys and signing path. Kraken Futures permissions are granular and ours appear not to include reading trade history. The executions-history fallback added in 1.19.7 has been **removed**: the call never got through, so its mapping never once executed — unverified code implying a working path that does not exist, against a payload the SDK types as `any`. The endpoint itself is kept, typed against the SDK's own `FuturesFill`, and starts working the moment a key carries the permission.
- Read-only `GET /accountFills` — executions on the ACCOUNT, newest first, distinct from `/trades` (the public tape for a symbol). Each fill carries the client order id the caller supplied, which is what makes it reconcilable: a fill the venue reports against one of our ids, for an order we recorded as cancelled-and-unfilled, is a fill we lost — provable per fill, with no argument from margin or position size, and a trade the user placed by hand drops out by construction because it carries no id of ours. Implemented for Kraken Futures (`getFills`, paged backwards via `since`); every other venue inherits the abstract default and returns an empty list rather than an error. Booked in the heavy rate-limit bucket alongside `getTradesHistory`, so walking account history competes with other history calls rather than with trading.

### Fixed

- **A Kraken Futures cancel that raced a fill reported the order as cancelled, and the filled position was lost.** `cancelOrderByOrderIdAndSymbol` checked only that the request succeeded and then returned a hand-built order with `status: 'CANCELED'`, `side: 'BUY'` and no executed quantity — none of it read from the response. Kraken answers a cancel with what actually happened to the order (`cancelStatus.status` is `'cancelled' | 'filled' | 'notFound'`), so an order that filled in the moment before the cancel arrived was reported to the caller as dead. The position stayed on the venue while the engine dropped it from the deal: an untracked position carrying no take-profit and no stop-loss, and a deal short by the filled size. The same fabricated fields also overwrote the order's real side and price wherever the caller merges the response, and silently discarded PARTIAL fills on genuine cancels. The verdict is now read: `filled` returns FILLED with the executed quantity and size-weighted execution price taken from the response's `EXECUTION` events (falling back to the account fills), `cancelled` preserves any partial fill, and `notFound` — or a `filled` the response gives no quantities for — is surfaced as an unknown order so the caller re-fetches and reconciles rather than trusting a cancel that was never observed. Side, price, quantity and client order id now come from the order snapshot Kraken returns instead of being assumed. Kraken **spot** is unchanged: its cancel response carries no fill information, so the same class of defect there needs a separate lookup.

## [1.19.1] - 2026-08-07

### Fixed

- Kraken signed REST requests now draw their nonce from a per-API-key counter shared across the whole process, instead of the SDK's per-client-instance one. Kraken requires the nonce for a key to strictly increase, and `@siebly/kraken-api` seeds `apiRequestNonce` as a field initialiser on each client — a guard that only covers requests sharing one instance. The connector builds a fresh exchange, and therefore a fresh `SpotClient`/`DerivativesClient`, for every request, so two concurrent calls on one key each read the same millisecond and emitted an identical nonce: Kraken accepted one and rejected the other with `EAPI:Invalid nonce`. This is the same defect Hyperliquid had (fixed 2026-07-14 with `hyperliquid/nonce.ts`); Kraken was given only the matching `retryErrors` entries at the time, which masked the collisions instead of preventing them, at the cost of a retry ladder on the affected calls. Note this closes the same-process window only — instances are separate processes and do not share the counter.

## [1.19.0] - 2026-08-05

### Added

- `GET /marginAvailableUsd` reports the USD margin available on pooled-collateral futures accounts, implemented for Kraken Futures' flex (`multiCollateralMarginAccount`) and defaulting to `null` — "no opinion" — on every other venue and account type. Kraken pools all collateral currencies into one cross-margin account, so a wallet funded only in EUR can still margin a USD-quoted perpetual; the per-currency balances from `/balance` show no USD at all in that case, which reads as an empty account to anything sizing off the quote asset. This is deliberately a separate endpoint rather than a synthetic entry in `/balance`: that list is also summed to value a user's portfolio, so publishing the pooled USD figure there next to the per-currency holdings would count the same money twice. Callers must treat `null` as "fall back to the quote-asset balance".

## [1.18.4] - 2026-08-04

### Fixed

- A declared IP allowlist can now only ever prove the positive: a populated list answers `yes`, and empty, absent **or an explicit `*` wildcard** all answer `unknown`. 1.18.3 still treated `['*']` as the exchange affirmatively stating "any IP" and returned `no`. That was wrong, and measurably so — Bybit emits `['*']` rather than `[]`, so re-probed credentials came back `no`: the change accomplished nothing for the exchange that motivated it. A wildcard is not a claim that the key is unrestricted; it means the key's own allowlist is empty, which is equally true of a key bound through the connect-a-third-party-app flow where the binding lives on the exchange's side. Such keys report `['*']` and still reject calls from unpublished addresses. The cost is deliberate: `ipRestricted` is now effectively binary (`yes`/`unknown`) and no key can be declared unprotected from this field alone — establishing that requires the two-sided capability probe. Binance is unaffected and can still answer `no`, because it declares `ipRestrict` as an explicit boolean rather than an allowlist to be inferred from.

## [1.18.3] - 2026-08-03

### Fixed

- An empty IP allowlist now answers `unknown` on **every** exchange, not just Bybit. 1.18.2 kept `'no'` for a present-but-empty field on OKX and Bitget on the reasoning that an empty field is the exchange affirmatively reporting no allowlist. That reasoning was wrong: OKX ("Linking third-party apps") and Bitget offer the same connect-a-third-party-app flow as Bybit, which provisions the key and configures its IP binding on the exchange's side, where it does not appear in the key's own allowlist. A key created that way is genuinely bound, reports an empty allowlist, and still rejects calls from outside its binding. Gainium's own connection guides steer users into that flow, so these are the common case rather than an edge case. An empty allowlist therefore cannot distinguish "unrestricted" from "restricted somewhere not visible here", and is not evidence either way. A populated list remains a reliable positive and an explicit `['*']` wildcard remains a reliable negative.

## [1.18.2] - 2026-08-03

### Fixed

- An empty IP allowlist is no longer read as "this key is unrestricted". The parsers previously flattened three different situations into `[]` and answered `ipRestricted: 'no'` for all of them: an allowlist the exchange reported as empty, a field the exchange omitted entirely, and — on Bybit — an allowlist that is empty in the API response while the key is in fact bound, because bindings made through Bybit's third-party-app flow are held on Bybit's side rather than in the key's own allowlist. A key in that last state reads empty here and still answers `10010 Unmatched IP` when called from an address outside its binding. The three are now distinguished: a populated list is `'yes'`, an explicit `['*']` wildcard is `'no'`, a present-but-empty field is `'no'`, an absent field is `'unknown'`, and for Bybit an empty list is `'unknown'` as well. Bitget (`ips`) and OKX (`ip`) no longer synthesise `[]` for a missing field. This follows the rule the module is built on — a parser that cannot tell must answer `unknown`, never `no` — and removes a false negative that reported IP-bound keys as unprotected.

## [1.18.1] - 2026-08-01

### Fixed

- Bitget: `wtow` is no longer treated as a withdrawal authority. The code was inferred rather than documented, and the authority sets returned by live keys contradict it — Bitget makes IP-binding mandatory on withdrawal-enabled keys, yet keys carrying `wtow` are markedly *less* likely to be IP-bound than keys without it, the opposite of what a real withdrawal permission would produce. Since main-app refuses a new connection whose key reports `withdraw: 'yes'`, this was wrongly turning away legitimate Bitget connections, citing a permission the key did not have. `chow`, the other plausible candidate, shows the same inverted pattern and is likewise not withdrawal; neither is added to the known-non-withdrawal list, since ruling a code out is not the same as knowing what it grants, so their keys still resolve to `unknown`.

## [1.18.0] - 2026-07-31

### Added

- Withdrawal-permission detection for exchange API keys. `getKeyPermissions()` reports what a key is allowed to do — withdrawal, internal transfer, IP allowlist — per exchange (Binance `apiRestrictions`, Bybit `query-api`, KuCoin `user/api-key`, OKX `account/config`, Bitget `spot/account/info`, Coinbase `key_permissions`, Kraken via a `WithdrawMethods` probe). Gainium only ever needs read + trade, and withdrawal is never required by any feature; until now nothing verified that a stored key was actually limited that way.
- `VerifyResponse.permissions` (optional, additive) and a new `GET /keyPermissions` endpoint for periodic re-auditing without running a full verification.
- Hyperliquid: detect a pasted **master** private key. An API/agent wallet key can only trade, a master key can withdraw; the account address was validated but the secret never was. The signer address is now derived with the SDK's own `getWalletAddress` and compared against the account.

### Notes

- Every state is tri-state; `unknown` never means `no`. The probe runs concurrently with verification, cannot change a verify verdict, and rejects nothing — reject-vs-flag policy lives in main-app, which knows whether a connection is new.

## [1.17.0] - 2026-07-30

### Added

- OKX Europe X-Perp futures (instType=FUTURES, ruleType=xperp) on the okxLinear rail for okxSource=my: instFamily->instId symbol translation with expiry-roll cache, account-scoped `GET /exchange/account/futures` instrument endpoint, `okxsource` on `GET /exchange/all`, X-Perp candles/tickers/funding on keyless clients, and X-Perp tickers merged into the futures price list. Contributed by a community member.

## [1.16.9] - 2026-07-29

### Fixed

- **Kraken: the public (per-IP) rate limit is now retried with backoff instead of failing instantly.** Kraken returns its public-endpoint limit as HTTP **200** with `{"error":["EGeneral:Too many requests"]}` in the body, so it matched neither the spot/futures strings in `retryErrors` nor the numeric `httpStatus` entries — `shouldRetry` was always false. Every rejected `/public/OHLC` call returned `NOTOK` immediately and the market-archive backfiller simply re-requested, so the connector hammered Kraken continuously instead of riding the limit out: the rejection never produced a `Retrying after` line, leaving candle backfill gapped. The code is now in `retryErrors` and gets the same slow rate-limit pacing (3 attempts, 30s apart) as `EAPI:Rate limit exceeded`. It deliberately does **not** trigger `noteRateLimited()`: that downgrades an *account's* private REST tier, and a per-IP public rejection says nothing about any account's private budget. Covered by `src/exchange/exchanges/kraken/rate-limit.spec.ts`.

## [1.16.8] - 2026-07-29

### Added

- **Kraken spot verify now rejects keys missing the "WebSocket interface" permission.** Such a key passes the REST balance probe, so the connection looked healthy while the user-stream connector's `GetWebSocketsToken` call was rejected with `EGeneral:Permission denied` forever — the user was never told and their bots silently fell back to delayed reconcile-sweep-only fill delivery. `verifyKraken` now calls the new `Kraken.verifyWebsocketPermission()` (a `GetWebSocketsToken` probe) after the balance check and fails with a user-facing reason naming the exact Kraken setting to enable, following the Hyperliquid agent-address guard precedent. Only a definite `EGeneral:Permission denied` rejects; transient errors (rate limit, 5xx) never block verification. Spot-only — Kraken Futures WS auth signs a challenge with the key itself and has no separate permission.

### Fixed

- **Kraken: retries no longer re-invoke the method with garbled arguments.** `handleKrakenErrors` retries with `cb.call(this, ...args)`, but 19 call sites passed only the timeProfile — so any retryable Kraken error re-called the method with the TimeProfile object in the first parameter slot (`symbol`/`order`), surfacing as unhandled `TypeError: ourSymbol.replace is not a function` 500s (seen on `latestPrice`, and on `getCandles` via WLFI-USD@krakenUsdm). Every call site now forwards the wrapped method's full argument list, matching the already-correct `getFundingRateHistory`/`futures_changeMarginType` sites.

## [1.16.6] - 2026-07-28

### Added

- **`src/exchange/helpers/symbolCodec.ts` — the single home for pair-symbol format knowledge** (Phase 1 of the symbol-format cleanup). Defines the canonical dashed `BASE-QUOTE` form and the adapter contract: resolve wire symbols through the asset map in one place per adapter, never fabricate a wire symbol on a lookup miss (return `null` → one-attempt `NOTOK Unknown pair`), and pass already-wire symbols through unchanged. Fallback-on-miss is only permitted while the asset map itself is unavailable, so a transient refresh outage degrades instead of hard-failing.

### Fixed

- **Hyperliquid: the two remaining fabrication holes now reject unknown symbols in one attempt instead of retrying HL's `500/null` for ~93s.** The 1.16.5 fix covered futures `getCandles` only; spot `getCandles` still passed an unknown pair through unchanged, and `getFundingRateHistory`'s coin lookup fell back to `split('-')[0]` — both forwarded fabricated coins to Hyperliquid. Both now resolve strictly (`resolveSpotCoin` / `resolveFuturesCoin`) and return `NOTOK Unknown Hyperliquid pair <symbol>` immediately. Verified against the live public API: pair, wire-coin and code forms all still return data (candles futures+spot, funding); compact forms reject in ≤1ms.

## [1.16.4] - 2026-07-25

### Fixed

- **`getFundingRateHistory` now accepts our normalized pair on Hyperliquid and Kraken Futures instead of failing on it forever.** The funding registry can hold either the exchange's own symbol or our pair form, but both connectors assumed the exchange form: Hyperliquid passed the symbol straight in as `coin` (every other info call converts via `getCoinNameByPair`), so `BTC-USDC` got an HTTP 500 from the info API and surfaced as `NOTOK`; Kraken Futures passed it straight through as `symbol`, so `BTC-USD` got `[400] Argument invalid: symbol`. Both now normalize first — Hyperliquid via the existing (idempotent) coin lookup, Kraken only for dash-bearing symbols, since futures codes never contain one — so an already-correct symbol is untouched. Verified against the live public endpoints: HL `BTC-USDC` 500 vs `BTC` 267 rows; Kraken `BTC-USD` 400 vs `PF_XBTUSD` success.

## [1.16.3] - 2026-07-18

### Fixed

- **Kraken Futures: a partially- or fully-filled resting order is no longer reported as `NEW`, which was causing the bot to re-buy the same size at the same price.** Kraken Futures reports a resting order with a raw status of `ENTERED_BOOK` / `partiallyFilled` / `untouched` even when `filled > 0`. `getOrderStatus` (primary) and `getAllOpenOrders` passed that raw status straight into `mapOrderStatus`, which lacked the Futures statuses (only spot `"partially filled"` with a space existed) so everything fell through to `NEW`. main-app keys off `PARTIALLY_FILLED`/`FILLED`, so the fill was never recorded and the bot opened the position again. Both futures paths now derive the status from `executedQty` vs `origQty` via a new `futures_deriveOrderStatus` helper (mirroring the `getOrderEvents` fallback: a terminal cancel/reject wins, otherwise fill-derived), and `mapOrderStatus` gained the Futures raw statuses plus an idempotent `PARTIALLY_FILLED` mapping so a derived status survives the re-map in `futures_convertOrder`. Unit repro: `src/exchange/exchanges/kraken/partial-fill.spec.ts` (10 assertions).

## [1.16.1] - 2026-07-16

### Fixed

- **Hyperliquid: a persistent `clearinghouseState` 429 no longer crashes the whole connector process.** When the short-TTL clearinghouseState cache is enabled (`HL_CH_STATE_CACHE_MS>0`), `HyperliquidChStateCache.track()` registered the in-flight fetch with `void p.finally(cleanup)`. `.finally()` returns a *new* promise that re-raises `p`'s rejection; that derived chain had no `.catch()`, so although the primary consumer (`await run` in `fetchClearinghouseState`, caught by the balance/positions fan-out) handled the error, the floating finally-chain surfaced it as an **unhandled rejection** — which Node ≥15 turns into a process exit. A sustained Hyperliquid rate-limit therefore killed the connector process, which was then restarted automatically, cascading into main-app `balance … hyperliquidLinear` Internal Server Errors, `[Funding] NOTOK`, and market-archive backfill failures for that venue. The retry/backoff added in 1.15.x did not prevent this: it fires *before* the final rejection, and the crash came from the exhausted-retry rejection escaping via the un-caught finally-chain. `track()` now swallows the finally-chain rejection (`.finally(cleanup).catch(() => {})`); the real error is still handled by the awaiting consumer. Bug only manifests with the cache enabled, which is why it never reproduced in local dev (cache defaults OFF).

## [1.15.11] - 2026-07-15

### Changed

- **Kraken: rate-limit rejections now retry 3x with 30s spacing instead of 10x with <=10s backoff.** `EAPI:Rate limit exceeded` / `apiLimitExceeded` shared the generic retry policy (10 attempts, exponential backoff capped at 10s), so under sustained per-account saturation every throttled call spawned up to 10 more requests while Kraken's counter only decays at ~0.33-0.5/s -- amplifying the storm. Rate-limit-class errors now get at most 3 attempts spaced 30s apart (sized to the counter decay); all other retryable errors keep the existing policy. Retries still re-enter `checkLimits`, preserving local budget accounting.

## [1.15.10] - 2026-07-14

### Fixed

- Kraken `getAllOpenOrders` no longer throws `Cannot read properties of undefined (reading 'replace')` when called without a symbol. Every other connector treats `getAllOpenOrders(symbol?)` as "all open orders for the account" when the symbol is omitted (e.g. the fill-failsafe reconciliation path calls it with no symbol), and the connector's own HTTP layer declares `symbol` optional — but the Kraken implementation required it and unconditionally ran `toKrakenSymbol(symbol)`, so an undefined symbol reached `String.prototype.replace` in the symbol mapper and crashed. The crash was caught by `handleKrakenErrors` and returned as an error result, so Kraken open-order polling **failed silently** for affected accounts (bot could not see its open orders → risk of missed/duplicate order logic) rather than crash-looping. Kraken now honors the connector-family contract: with no symbol it returns all open orders (skips the per-symbol filter), and only maps+filters when a symbol is given. Both spot and futures branches are fixed.

### Changed

- `KrakenSymbolMapper.toKrakenSymbol` / `toOurSymbol` now return `''` for undefined/empty input instead of throwing on `.replace()` — a defensive guard for the mapper's ~30 call sites (widest-blast-radius `core/` code).
- `handleKrakenErrors` now distinguishes connector-side JS faults (`TypeError`/`ReferenceError`/`RangeError`/`SyntaxError` with no error body/response) from genuine Kraken API rejections: they log as `Kraken connector error (<name>)` with a stack instead of masquerading as `Kraken API error`, so log-triage can tell a code bug from an exchange rejection.

## [1.15.9] - 2026-07-14

### Fixed

- Hyperliquid signed actions no longer fail with `invalid nonce: duplicate nonce` under concurrent same-signer requests. The connector builds a fresh `ExchangeClient` per request, so the SDK's per-client nonce counter never spanned concurrent requests — two actions in the same millisecond emitted an identical `Date.now()` nonce (worst in cancel-heavy DCA/grid rebalances, which fire many single-order cancels back to back). A per-signer monotonic nonce is now shared across all in-process clients, and nonce collisions are added to the retry set for both Hyperliquid and Kraken (combo-bot Kraken legs hit the same class via `EAPI:Invalid nonce`). Nonce rejections are pre-execution, so re-signing with a fresh, higher nonce is safe and cannot double-place or double-cancel. This removes the transient, self-recovering `botError` alerts users were getting for it.

### Changed

- Bitget spot candle reads now page the recent `/spot/market/candles` endpoint at its documented max of 1000 candles/call (was 200), while `/spot/market/history-candles` stays correctly capped at 200. Each range read that stays inside the recent-lookback window now issues ~5x fewer upstream requests, which is the dominant driver of the `Bitget request must sleep` rate-limit churn in the connector (getSpotCandles was the single largest source). Chunk striding in the mixed recent/historic path advances by the page size of the endpoint each chunk uses, so no bars are skipped. Futures candles are unchanged (they use the 200-capped history endpoint; raising them requires an endpoint switch, tracked separately).

## [1.15.7] - 2026-07-12

### Fixed

- Kraken spot `submitOrder` no longer reports a just-placed order as "Order not found in open orders". After a successful submit we hold the order's txid, so the post-submit confirmation now retries the exact `getSpotOrderByTxid` (QueryOrders) lookup a few times to ride out Kraken's brief read-after-write lag before ever falling back to the ambiguous userref path — and the final fallback prefers the txid so `getOrder` re-routes through the exact `isKrakenSpotTxid` lookup. Previously a single QueryOrders miss dropped straight to the userref lookup, where every Gainium client id collapses to one shared userref (`parseInt(id.slice(0,8),16)` stops at the first non-hex char, e.g. all `CMB-*` → 12), so a live order could not be matched and combo/grid/dca placement surfaced a false failure.

## [1.15.6] - 2026-07-11

### Fixed

- Hyperliquid connection verification now rejects an **API/agent wallet address** entered in place of the main account address. HL signs orders with the agent key but executes them on the master account, while every info request (balance/positions/orders) targets the address stored on the connection — so an agent address verified "fine" (an empty balance is a valid response) yet left the bot blind to its own positions and fills: `unknownOid` on order read-back, deals frozen with no recorded entry, and (via base-order retries) doubled positions with no take-profit. `verifyHyperliquid` now calls HL `userRole` on the entered address and, when it resolves to `role: "agent"`, fails verification with a clear message naming the correct main account address to use.

### Reverted

- Reverted the 1.15.5 Hyperliquid numeric-`oid` fallback in `getOrder`. It was built on a misdiagnosis — the observed `unknownOid` reports were either transient cloid lag already handled by the existing retry, or (the real case) an agent address being queried, which no order-read fallback can fix. The fallback added latency on the failing path without resolving any real defect. `getOrder`/`openOrder` return to the 1.15.4 behaviour.

## [1.15.5] - 2026-07-11

### Fixed

- Hyperliquid orders no longer surface a spurious `unknownOid` error for orders the exchange actually accepted. After placing an order, `getOrder` re-fetched it **by cloid** (`newClientOrderId`); under load HL's cloid→oid index lags, so `orderStatus` returned `unknownOid`, and once the retry window (~9.5s) was exhausted the error propagated to the bot even though the order had been placed (and often filled). The place response already returns HL's **authoritative numeric `oid`** synchronously — `openOrder` now captures it and `getOrder` falls back to querying by that oid (which resolves immediately) before giving up. Prior fixes only lengthened the cloid retry window; this removes the root cause.

## [1.15.4] - 2026-07-10

### Fixed

- Kraken Futures now records the **actual average fill price** instead of the limit price. `getOrderStatus`/`getOrderEvents` only expose an order's `limitPrice`, so a limit order that filled better than its limit (common for marketable base orders) was reported at the worse limit price — understating deal P/L (e.g. entry booked at 63528 when Kraken filled at 63264, showing +$1.52 net where the real result was ~+$2.79). `getOrder` now fetches `getFills` for filled orders, computes the size-weighted average execution price, and passes it through as `avgPrice` + `price` + `cummulativeQuoteQty` so main-app's fill logic resolves the true entry on both the placement and poll/reconcile paths. Falls back to the limit price when no fills match (or on a transient `getFills` error), so order recording never breaks.

## [1.15.3] - 2026-07-10

### Fixed

- Kraken Futures rate-limit (`{error:"apiLimitExceeded", httpStatus:429}`) is now retried with backoff. The retry list only had spot's `EAPI:Rate limit exceeded`, so futures 429s were thrown straight through and surfaced to users as an uncategorized `apiLimitExceeded`.

### Changed

- `futures_changeLeverage` / `futures_changeMarginType` now dedupe redundant `setLeverageSettings` calls via a process-level cache of the last confirmed leverage-preference per (account, symbol). Multi-pair futures bots re-set leverage/margin on every deal open, spraying the `leveragepreferences` endpoint across pairs and self-inflicting the 429s above. Cache writes only on confirmed success; 30-min TTL self-heals external changes.

## [1.15.2] - 2026-07-07

### Fixed

- Kraken xStock live prices: `getAllPrices` now also fetches the tokenized Ticker (`asset_class: tokenized_asset`), so deals on Kraken stock pairs get a last/mark price (Kraken serves it even out of hours) instead of "Price unavailable" (which also blocked unrealized P&L / TP-SL).


## [1.15.1] - 2026-07-06

### Fixed

- Kraken xStock fees: `getUserFees`/`getAllUserFees` now fetch the tokenized universe (`aclass: tokenized_asset`), so fees resolve for stock pairs (e.g. PGx-USD) instead of throwing "Pair not found" → "User fee not found".


## [1.15.0] - 2026-07-06

### Added

- Kraken spot now supports tokenized-equity ("xStocks") pairs (e.g. `AAPLx-USD`, `SPYx-USD`). Kraken hides these from the default `AssetPairs` response and rejects every per-pair call that omits the tokenized flag ("Unknown asset pair"), so none surfaced before. `getAllExchangeInfo` (spot) now makes a second `AssetPairs` call with `aclass: 'tokenized_asset'`, merges those pairs, tags each `assetClass: 'etf' | 'stock'` (ETF/index trackers curated in `KRAKEN_XSTOCK_ETFS`, everything else `'stock'`), and registers them via `KrakenSymbolMapper.setTokenized()`. Per-pair spot calls — `latestPrice` (Ticker), `getCandles` (OHLC), `getTrades` (RecentTrades) and `openOrder` (AddOrder) — inject `asset_class: 'tokenized_asset'` for tokenized symbols via `xstockParams()`. Param-name quirk preserved: `AssetPairs` uses `aclass`, all other calls use `asset_class`.
- ADDITIVE + flag-gated: enabled by default, disabled with `KRAKEN_XSTOCKS_ENABLED=false`, and skipped in demo/testnet. Ordinary crypto Kraken spot/futures pairs are unaffected — they carry no `assetClass` and never receive the `asset_class` param.

## [1.14.3] - 2026-07-06

### Fixed

- Kraken spot `getOrder` now resolves a Kraken order txid via QueryOrders (guarded by txid-format detection). main-app already translates our client id to the stored txid before polling Kraken order status (reconcile / checkOrdersAfterReconnect), but the connector could only look up by userref (`parseInt('O…',16)=NaN`), so that path never resolved — resting Kraken spot fills were never reconciled. This repairs the missed-fill reconcile backstop for Kraken; pairs with main-app preserving the local clientOrderId in the merge.

## [1.14.2] - 2026-07-06

### Fixed

- Kraken spot order placement re-fetched the just-placed order by userref, which collides across ALL Gainium client order ids (shared "D-…"/"GRID-…" prefixes all parse to the same int) — with ≥2 such orders on an account, an instantly-filled market order came back as a DIFFERENT resting order (open, 0 filled) and the fill was silently never registered on the deal. Now resolves by the Kraken txid via QueryOrders (exact, state-independent), falling back to the legacy lookup. Also report the average executed price (not descr.price, which is '0' for market orders) in QueryOrders/closed-orders results.

## [1.14.1] - 2026-07-05

### Fixed

- Hyperliquid futures balance under-reported total equity. `futures_getBalance` derived `locked` from `marginSummary.totalMarginUsed` (open-position margin only), so `free + locked = withdrawable + positionMargin` omitted the collateral HL reserves for OPEN ORDERS — a leveraged account with deep resting grid/DCA ladders showed far less than its real `accountValue` (an account could show far less than its true account value). Derive `locked = accountValue - free` (free = `min(withdrawable, accountValue)`) so total equals `accountValue`; still clamps `locked >= 0` and collapses the anomalous non-primary `accountValue=0` dex-state to zero (no phantom balance).

## [1.14.0] - 2026-07-04

### Added

- Hyperliquid spot: emit `isCanonical` per pair (HL-canonical or Unit-bridged = true; permissionless HIP-1 = false) for the dashboard "Canonical only" pair-picker filter.

### Changed

- Hyperliquid spot: stop hiding permissionless TradFi-namesquat tokens; surface every pair and let the dashboard filter/classify them. Equity/RWA spot tokens are still classified via `perpCategories`.

## [1.13.4] - 2026-07-04

### Fixed
- Hyperliquid `spot_getBalance` now clamps a negative spot `hold` to `0`. Hyperliquid can return a negative `hold` on spot-perp / builder-dex wallets (observed live); the old `free = total - hold` inflated `free` by the absolute hold (a funded wallet's free balance read far above the real figure, and an empty one showed a phantom balance) and `locked = hold` went negative. Now `locked = max(0, hold)` and `free = max(0, total - locked)`, so `free + locked === total` and neither value is phantom. This is the true source of the wrong Hyperliquid free/locked seen in the dashboard; the earlier `futures_getBalance` and main-app `normalizeLocked` fixes addressed the negative-`locked` symptom but not the inflated spot `free`.

## [1.13.3] - 2026-07-04

### Fixed
- Hyperliquid `futures_getBalance` now also bounds `free` by the dex-state's own value — `min(withdrawable, accountValue - locked)` — instead of the raw account-level `withdrawable`. Prevents a phantom balance (e.g. a phantom `free` on a state whose `accountValue=0`) from surfacing the account total under a non-primary collateral asset. No change for healthy single-collateral accounts where `withdrawable ≤ accountValue - marginUsed`.

## [1.13.2] - 2026-07-04

### Fixed
- Hyperliquid `futures_getBalance` now derives `locked` from `marginSummary.totalMarginUsed` (per-collateral, always ≥ 0) instead of `accountValue - withdrawable`, which produced a negative `locked` whenever an account-level `withdrawable` exceeded a given dex-state's `accountValue` (e.g. a non-primary collateral reading `accountValue=0`). Fixes negative locked balances propagating to the `balances` collection and wrong "available" display.

## [1.13.1] - 2026-07-04

### Fixed
- Binance.US API-key verification now hits the spot `GET /api/v3/account` (`getAccountInformation`) instead of the Binance.com-only `GET /sapi/v1/account/info` (`getAccountInfo`), which 404s on Binance.US. Every Binance.US key was being rejected as invalid regardless of its actual validity/permissions.

## [1.13.0] - 2026-07-04

### Changed

- Hyperliquid: all Unit-bridged spot bases now normalize to their canonical ticker (`UETH→ETH`, `USOL→SOL`, … — previously only `UBTC→BTC`), derived authoritatively from `spotMeta` `fullName` with a collision guard (`UPUMP`/`UMOG`/`UUUSPX` stay raw). Both the display pair and the wallet balance asset are normalized, and the raw Unit pair is dual-registered so bots created before the change still resolve.

### Fixed

- Hyperliquid: spot balances now reconcile to the pair base (`UBTC` wallet asset → `BTC`), so SELL side and bot funds no longer read 0 for spot holdings, for every Unit token — not just BTC.

### Removed

- Hyperliquid: un-curated HIP-1 permissionless spot tokens that namesquat a TradFi ticker (`AAPL`, `TSLA`, `MSFT`, … — one-genesis-address synthetics with near-zero depth) are now hidden from the spot listing. The real, curated equity exposure is the HIP-3 perp, classified on the perp path.

## [1.12.0] - 2026-07-04

### Added
- OKX Europe (`okxsource=my` → eea.okx.com) authoritative spot instruments. New `GET /exchange/account` endpoint + `OKXExchange.getAccountSpotExchangeInfo()` hit the authenticated, account-scoped `/api/v5/account/instruments` and return the account's real tradeable universe (USDC/EUR spot) — the public feed still advertises the global USDT set EU accounts cannot trade. The instrument→`ExchangeInfo` mapper is now shared between the public and account-scoped paths. Non-OKX exchanges resolve to a "not supported" default.

## [1.11.1] - 2026-07-04

### Fixed
- Binance/Binance.US API-key verification now reports the exchange's real rejection (`code` + message from the client's `.body`/`.response.data`) instead of the useless `Binance us catch [object Object]`. Add-exchange failures for Binance.US were unreadable in the logs, hiding whether the cause was the key, permissions, or IP.

## [1.11.0] - 2026-07-02

### Added
- Authoritative `assetClass` for **Binance** USDⓈ-M TradFi-Perps, read from the exchange's own `underlyingType` in `getAllExchangeInfo`: `EQUITY`/`KR_EQUITY`/`PREMARKET` → `stock` (an `ETF` subtype → `etf`), `COMMODITY` → `commodity`. `COIN` and Binance's crypto composite `INDEX` (BTCDOM/DEFI/ALL) stay crypto, so existing pairs are untouched. Lets stock/commodity symbols surface under their own asset class downstream.

## [1.10.0] - 2026-07-01

### Added
- Authoritative `assetClass` for **Hyperliquid** HIP-3 builder-dex (TradFi) perps from its own `perpCategories` info endpoint: `stocks`/`preipo` → `stock`, `commodities` → `commodity`, `indices` → `index`, `fx` → `forex`. Crypto/native perps stay crypto. (Supersedes the 1.9.0 note that Hyperliquid exposes no signal — the signal lives in the separate `perpCategories` endpoint, keyed by `dex:ASSET`.)

### Changed
- Bitget **SPOT** tokenized stocks (reality tokens `rTSLA`/`rAAPL`/…, v3 `symbolType: stock`) are now **excluded** from spot exchange-info — they are not tradeable through Bitget's API yet, so surfacing them as tradeable pairs was misleading. Re-enable by removing the filter in `spot_getAllExchangeInfo` once Bitget supports API trading for reality stocks. Metals (PAXG/XAUT) are unaffected.

## [1.9.0] - 2026-06-30

### Added
- Authoritative `assetClass` extended to **Bybit** and **Kraken** (same no-heuristics rule as Bitget):
  - Bybit reads its own `symbolType` from v5 instruments-info — spot tokenized equities (`xstocks`) → `stock`; linear perps `stock` → `stock` and `commodity` → `commodity` (Bybit's own label for oil/XAU/XAG, kept verbatim).
  - Kraken Futures reads its own `category` from `/derivatives/api/v3/instruments` — `xStocks`/`Pre-IPO` → `stock`, `Forex` → `forex`, `Commodities` → `commodity`. Kraken's crypto buckets (`Real-world assets`, `DTF`, Layer 1/DeFi/…) stay crypto; Kraken **spot** exposes no class signal (`aclass_base` is uniformly `currency`) so it stays crypto.
- Investigated and left crypto (no authoritative TradFi field exposed): OKX (`instCategory` is a fee tier; `pre_market` is crypto), Binance, KuCoin, Coinbase, Hyperliquid.

## [1.8.0] - 2026-06-30

### Added
- Authoritative asset class per symbol on `ExchangeInfo` (`assetClass`: crypto/stock/etf/commodity/metal/forex/index). Bitget populates it from the unified v3 instruments endpoint (`symbolType`) for both spot and futures — no heuristics. Other exchanges leave it unset (default crypto downstream).

## [1.7.2] - 2026-06-28

### Fixed
- Kraken Futures hedge mode now reports one-way/netting (`getHedge` → false) instead of a hardcoded `true`, which had permanently blocked neutral futures grid bots with "Bot cannot run in hedge mode"
- Kraken spot `submitOrder` re-resolves the just-placed order by its client order id instead of the Kraken txid, so a resting limit order placed below market is no longer wrongly closed with "Order not found in open orders"

## [1.7.1] - 2026-06-25

### Fixed
- Binance spot rebate now queries the apiReferral endpoint (`sapi/v1/apiReferral/rebate/recentRecord`) instead of the sub-account broker endpoint, so records carry orderId/email and can be attributed to users

## [1.7.0] - 2026-06-22

### Added
- Get funding rate hsitory

## [1.6.1] - 2026-06-08

### Fixed
- Bitget futures balance

## [1.6.0] - 2026-06-04

### Added
- Kucoin hedge mode

## [1.5.2] - 2026-06-02

### Added
- Hyperliquid builder fees

## [1.5.1] - 2026-06-01

### Changed
- Hyperliquid balance 422 error retry and log

## [1.5.0] - 2026-05-28

### Added
- Self-hosted admin-config sync (gated by `ADMIN_CONFIG_ENABLED`). Reads
  `gainium:admin:enabled_exchanges` from Redis, subscribes to
  `gainium:admin:config` pubsub for sub-second propagation, and runs a
  10s periodic refresh as a safety net for dropped messages. When the
  flag is off (cloud / unflagged deployments) every code path is a hard
  no-op — no Redis connection opened, no timers, no log lines.

## [1.4.3] - 2026-05-06

### Fixed
- Hyperliquid asset index shift

## [1.4.2] - 2026-05-05

### Fixed
- Hyperliquid handle infinite loop

## [1.4.1] - 2026-05-05

### Fixed
- Hyperliquid not respect limits

## [1.4.0] - 2026-05-04

### Added
- Hyperliquid HIP-3 support

## [1.3.5] - 2026-05-04

### Fixed
- Binance handle HTML 500 error

## [1.3.4] - 2026-04-20

### Changed
- Hyperliquid request fills for limit orders

## [1.3.3] - 2026-04-07

### Changed
- Improve bitget get spot candles request

## [1.3.2] - 2026-03-09

### Changed
- Drop Kraken Coinm support 

## [1.3.1] - 2026-03-06

### Fixed
- Kraken Coinm base asset precision
- Get Coinm candles request

## [1.3.0] - 2026-03-04

### Added
- Kraken

## [1.2.1] - 2026-02-06

### Changed
- Added OKX host app.okx.com

## [1.2.0] - 2026-01-28

### Added
- Support Binance ED25519 keys. 

## [1.1.21] - 2026-01-08

### Changed
- Workaround for Bybit EU pairs. 

## [1.1.20] - 2026-01-08

### Changed
- Handle Binance Request throttled by system-level protection error. 

## [1.1.19] - 2026-01-06

### Changed
- Bybit host. 

## [1.1.18] - 2025-12-12

### Fixed
- Bitget futures candles error. 

## [1.1.17] - 2025-12-08

### Changed
- Hyperliquid retry count. 

## [1.1.16] - 2025-11-11

### Fixed
- Bitget get candles request. 

## [1.1.15] - 2025-11-11

### Fixed
- Hyperliquid sub-account requests without vault address. 

## [1.1.14] - 2025-11-10

### Added
- Hyperliquid sub-account support. 

## [1.1.13] – 2025-11-06

### Fixed
- Hyperliquid queue

## [1.1.12] – 2025-11-03

### Added
- Hyperliquid significant figures check

## [1.1.11] – 2025-10-29

### Changed
- Hyperliquid retry get order amount

## [1.1.10] – 2025-10-27

### Fixed
- Hyperliquid futures balance

## [1.1.9] – 2025-10-22

### Changed
- Bybit coinm quote workaround

## [1.1.8] – 2025-10-20

### Fixed
- Bitget USDC product type

## [1.1.7] – 2025-10-20

### Changed
- Coinbase retry count

## [1.1.6] – 2025-10-13

### Changed
- Bitget limiter logic

## [1.1.5] – 2025-10-07

### Changed
- Hyperliquid price precision logic

## [1.1.4] – 2025-10-01

### Fixed
- Hyperliquid get order retry

## [1.1.3] – 2025-09-29

### Changed
- Updated hyperliquid asset helper logic

### Fixed
- Spot order placement

## [1.1.2] – 2025-09-26

### Fixed
- Hyperliquid all open orders response

## [1.1.1] – 2025-09-26

### Changed
- Hyperliquid market order price deviation
- Hyperliquid spot reduce only flag
- Hyperliquid retry get order

## [1.1.0] – 2025-09-24

### Added
- Hyperliquid integration

## [1.0.13] - 2025-09-01

### Changed
- Bitget futures total balance calculation

## [1.0.12] - 2025-08-29

### Changed
- Bybit do not retry 403 error
  
## [1.0.11] - 2025-08-25

### Changed
- Bybit pre launch pairs

## [1.0.10] - 2025-08-19

### Fixed
- Coinbase limit_limit_gtc undefined

## [1.0.9] - 2025-08-18

### Fixed
- Kucoin handle error in change margin type method

## [1.0.8] - 2025-08-07

### Changed
- Binance logs reduced

## [Unreleased]

## [1.0.7] - 2025-07-24

### Changed
- Binance futures to drop long requests
- Bump dependencies

## [1.0.6] - 2025-07-16

### Added
- Added support for Bybit regional hosts (com, eu, nl, tr, kz, ge)
- New `BybitHost` enum with regional API endpoint mappings
- Enhanced Bybit exchange implementation to support host selection
- Added `bybitHost` parameter to exchange factory and verification helpers

### Changed
- Updated exchange service to accept `bybitHost` parameter
- Modified exchange controller to handle Bybit host configuration
- Enhanced verification helpers to support Bybit host validation
- Updated Bybit exchange constructor to accept optional host parameter

### Fixed
- Coinbase pagination

## [1.0.5] - 2025-07-10

### Added

- Added `futures_changeMarginType` method to KuCoin exchange implementation
- Support for switching between ISOLATED and CROSS margin modes in KuCoin futures
- Enhanced futures trading capabilities with margin mode management

## [1.0.4] - 2025-06-30

### Changed

- Switched to npm package manager
- Removed yarn.lock file (no longer needed with npm)

## [1.0.3] - 2025-06-27

### Security
- Bumped module versions to fix known vulnerability

### Changed
- Bumped binance-api-node from ^0.12.0 to ^0.12.9
- Bumped bitget-api from ^2.0.13 to ^2.3.5
- Bumped bybit-api from ^3.3.3 to ^4.1.13
- Bumped coinbase-advanced-node from ^3.0.1 to ^4.1.0
- Bumped okx-api from ^1.1.3 to ^2.0.5
- Updated exchange connector logic to accommodate new package versions
- Updated Bybit custom REST client implementation
- Updated exchange type definitions and implementations for Bitget, Bybit, and OKX
- Updated Binance exchange connector implementation

## [1.0.2] - 2025-06-26

### Added
- Introduction of custom REST clients for exchange implementations
- Enhanced exchange connector functionality across multiple exchanges

### Changed
- Updated Binance exchange implementation with custom REST client
- Updated Bybit exchange implementation with custom REST client
- Updated Bitget exchange implementation with custom REST client
- Updated Kucoin exchange implementation with custom REST client
- Updated OKX exchange implementation with custom REST client
- Updated Coinbase exchange implementation with custom REST client
- Adjustments made to corresponding test.ts files for all exchange implementations
- Enhanced rate limiting functionality for exchange implementations
- Refined verification helpers
- Updated environment sample configuration
- Updated project documentation (README.md)
- Updated dependency lockfile (yarn.lock)
- @gainium/kucoin-api updated from 1.0.3 to 1.0.4

### Fixed
- Various bug fixes and improvements across exchange implementations
- Enhanced error handling and reliability

### Removed
- Deleted src/utils/crypto.ts file

## [1.0.1] - Previous Release
- Initial stable release
