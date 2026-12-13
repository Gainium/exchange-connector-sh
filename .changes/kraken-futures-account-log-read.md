---
bump: minor
section: Added
---
- Read-only `GET /accountLog`: Kraken Futures account-log entries (fee, realised P&L, trade price, execution id and entry type per fill, liquidation or funding entry), newest first, paged by `before`; other venues answer NOTOK
