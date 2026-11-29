---
bump: patch
section: Fixed
---
- Kraken spot orders read back from the venue now carry the platform pair (e.g. `ZEC-EUR`, `BTC-USD`) for pairs whose Kraken name uses the legacy X/Z asset prefixes, instead of the venue's altname or a prefix-stripped guess
