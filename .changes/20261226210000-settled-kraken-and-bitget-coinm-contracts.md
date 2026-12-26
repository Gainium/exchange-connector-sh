---
bump: patch
section: Fixed
---
- Kraken futures: positions and fills can be read for a perpetual the exchange no longer lists. The connector asked for it under a spelling Kraken does not use, so an open position on it looked like no position. The positions answer now carries `removedContracts: true`.
- Bitget coin-margined on a unified account: the orders Bitget places to settle a delisted contract are returned as account fills marked `fillType: 'settlement'`, and the answer carries `settlements: true`.
