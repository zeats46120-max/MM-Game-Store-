# MM Game Store — Myanmar demand × PacketUP HUB selection (2027-01-02)

Selection requested by owner: new games must appear at PacketUP HUB and have evidence of demand in Myanmar. This supersedes the earlier expansion candidate list for **production**. Charts are download/revenue proxies, not verified player counts. Supplier public listings confirm product existence, not private account prices, stock, exact SKU, or the compatibility of any specific player ID.

Sources:
- [Myanmar Google Play free chart, Jan 1 2027](https://appwinners.eu/charts/android/mm/free/game)
- [Myanmar Google Play grossing chart, Jan 1 2027](https://appwinners.eu/charts/android/mm/grossing/game)
- [Myanmar Google Play action grossing chart, Jan 1 2027](https://appwinners.eu/charts/android/mm/grossing/game-action)
- [Myanmar Apple public free chart](https://apps.apple.com/mm/iphone/charts)
- [Myanmar iPhone free history, Dec 19 2026](https://appwinners.eu/charts/ios/mm/free/games)
- [Myanmar iPhone grossing chart archived Dec 19 2026](https://storelift.net/charts/mm/games/grossing/)
- [AppsXray Google Play grossing Myanmar, Jan 1 2027](https://appsxray.com/charts?category=GAME&chart=grossing&country=MM)
- [Myanmar Valorant team competition record](https://www.vlr.gg/team/19875/myanmar)
- [PacketUP HUB direct top-up catalog](https://packetuphub.com/en/catalog/game-top-up)

| Selected game | Myanmar demand signal | Supplier region/format | Status before release |
|---|---|---|---|
| [Whiteout Survival](https://packetuphub.com/en/catalog/whiteout-survival) | Android grossing #7 Jan 1; iOS grossing #5 Jan 1 | GLOBAL | core |
| [Kingshot](https://packetuphub.com/en/catalog/kingshot) | Android grossing #8 Jan 1 | GLOBAL | core |
| [GOV: Nikke](https://packetuphub.com/en/catalog/goddess-of-victory-nikke) | Android grossing #13 Jan 1 | GLOBAL; UID + server | core |
| [8 Ball Pool](https://packetuphub.com/en/catalog/8-ball-pool) | Apple Myanmar free #13, crawl late December | GLOBAL | core |
| [Blood Strike](https://packetuphub.com/en/catalog/blood-strike) | Android action grossing #14 Jan 1 | GLOBAL | core |
| [Arena Breakout](https://packetuphub.com/en/catalog/arena-breakout) | Android action grossing #24 Jan 1 | GLOBAL | core |
| [Honkai Star Rail](https://packetuphub.com/en/catalog/honkai-star-rail) | Google Play grossing #54 Jan 1 per AppsXray | GLOBAL; UID + server | core |
| [Wuthering Waves](https://packetuphub.com/en/catalog/wuthering-waves) | Google Play grossing #64 Jan 1 per AppsXray | GLOBAL; UID + server | core |
| [Zenless Zone Zero](https://packetuphub.com/en/catalog/zenless-zone-zero) | iOS grossing #4 Dec 19 | GLOBAL; UID + server | core |
| [Racing Master](https://packetuphub.com/en/catalog/racing-master-sea) | iOS free #27 Dec 19 | SEA | core |
| [EA Sports FC](https://packetuphub.com/en/catalog/ea-sports-fc-mobile) | Android free #21 and grossing #25 Jan 1 | ID/KH/MY/SG only | conditional: supported account region required; no MM SKU shown |
| [Valorant](https://packetuphub.com/en/catalog/valorant) | Myanmar team at Nov 2026 China-ASEAN competition; local competition evidence, not population count | ID/KH/MY/PH/SG/TH/VN | conditional: supported account region required; no MM SKU shown |
| [Roblox (Robux)](https://packetuphub.com/en/catalog/roblox-robux-username) | Android grossing #1, free #6 Jan 1; Apple free #2 late December | GLOBAL username | conditional: username-specific order, eligibility/limits; code products separate |

## Implementation

- Added 13 chosen games to production catalog as **inactive** (10 direct UID candidates with GLOBAL or SEA listings; 3 conditional candidates), with 13 associated ID/server settings and no package rows. Verified production now contains 21 total games (8 original active, 13 inactive), original 9 packages unchanged. No purchase or supplier activation.
- Staging already had 11 of these candidates; added 8 Ball Pool and Roblox as inactive, with corresponding settings. Other previously drafted games remain inactive staging-only, not copied to production.
- Roblox username products need eligibility and order-field compatibility tests; never request game passwords or 2FA codes. FC Mobile and Valorant: no Myanmar-specific region advertised; confirm user's actual supported account region before activation.
- Existing Free Fire is region-locked. Public [Free Fire region list](https://packetuphub.com/en/catalog/free-fire-top-up) does not explicitly list Myanmar; real account region check required before routing any purchase. No existing live game or price was changed.
- eFootball and Clash of Clans are popular but a matching PacketUP UID supplier product was not verified, so not added. Avoid assuming a generic game gift card fulfills an in-game order.
- No wholesale price guessed or retail benchmark treated as supplier cost. Next: signed read-only API GET /v1/products, exact SKU/availability/account region and actual wholesale prices; map valid packages, compute selling prices, test in staging, activate only verified products. Do not place orders or fund supplier balance.
