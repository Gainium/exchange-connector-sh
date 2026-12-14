---
bump: patch
section: Fixed
---
- Hyperliquid spot candles from /datafeed/candles: the route called a client from another exchange's branch and failed every request; it now uses the Hyperliquid spot client.
