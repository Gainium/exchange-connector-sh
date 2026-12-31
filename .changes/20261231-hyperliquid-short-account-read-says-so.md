---
bump: patch
section: Fixed
---
- Hyperliquid open orders and positions name the builder dexes an answer leaves out (`skippedDexes`), so a shortened list is no longer taken for the whole one
- Hyperliquid open orders for one symbol always read the dex that lists it
- `GET /open/all` and `GET /positions` accept `full=true`, which reads every Hyperliquid builder dex; the answer is marked `incomplete` if one could not be read
