---
bump: minor
section: Added
---
- Read-only `GET /balanceRaw`: Kraken spot balance rows as the venue reports them (balance, credit, credit_used, hold_trade), before they are reduced to free/locked. Every other venue answers NOTOK.
