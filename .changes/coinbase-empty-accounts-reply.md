---
bump: patch
section: Fixed
---
- Coinbase: a balance reply that arrives with no account list is now retried briefly and then reported as "Coinbase balance response has no accounts", instead of failing at once with `balances.data is not iterable`
