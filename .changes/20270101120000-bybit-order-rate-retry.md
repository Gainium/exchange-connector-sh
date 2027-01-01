---
bump: patch
section: Fixed
---
- Bybit futures: a market order that closes a position and is refused because the account sent too many orders in one second is now sent again after about a quarter of a second instead of a full second. Other orders refused for the same reason get two more tries before they are given up
