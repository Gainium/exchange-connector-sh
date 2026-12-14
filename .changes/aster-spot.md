---
bump: minor
section: Added
---
- Aster spot (`aster`): same agent-wallet signing and nonce source as perpetuals, spot balances, orders, fees, candles and prices, outcome markets left out of exchange info, optional builder fee parameters, and a spot-permission check on verify, a MARKET order read back until filled (spot answers it unfilled), and refusals mapped from live answers (min order value as a notional refusal, builder fee above the approved cap as builder not approved)
