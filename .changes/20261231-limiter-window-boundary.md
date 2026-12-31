---
bump: patch
section: Fixed
---
- Hyperliquid, Binance, Bitget and Coinbase: a request held by the connector's own rate limiter is sent when the limit window rolls over; waking exactly on the boundary no longer costs a second full window
