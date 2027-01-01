---
bump: patch
section: Fixed
---
- OKX spot: looking up an order that cost nothing now returns the zero fee with its coin. OKX states the zero fee and zero rebate in two different coins, and the coin was left out, so the zero could not be used.
