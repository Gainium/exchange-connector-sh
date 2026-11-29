---
bump: patch
section: Fixed
---
- Kraken spot open-orders count and list for one pair matched rows by the AssetPairs key instead of the altname the venue writes on each row, so pairs like BTC, ETH, XRP and ZEC always read zero open orders
