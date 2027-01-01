---
bump: patch
section: Fixed
---
- Bybit futures and Bitget futures: account fills are now read for the symbol asked for. When many positions were closed on the exchange at once, the fills that closed one of them could be missing from the answer, so its closing price stayed unknown
