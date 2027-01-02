# Catalog draft and account fields — 2027-01-02

Owner requested game-specific packages, player ID, server ID, dropdowns, and future supplier compatibility. 21 selected games, 230 supplier-listed package candidates (161 ordinary/core, 69 conditional region/username). Prices and SKU IDs are intentionally unknown. This manifest is a review allow-list, **not an order or supplier import**. Public listing is not proof of owner-account stock. See [PacketUP API product contract](https://packetuphub.com/en/docs) and [ID/server guide](https://packetuphub.com/en/guides/uid-top-up).

| Game | Product region | Account fields | Packages | Status |
|---|---|---|---:|---|
| [Mobile Legends: Bang Bang](https://packetuphub.com/en/catalog/mobile-legends-global) | GLOBAL | UID + Zone ID (text) | 16 | core |
| [PUBG Mobile](https://packetuphub.com/en/catalog/pubg-mobile) | GLOBAL | UID | 14 | core |
| [Magic Chess: Go Go](https://packetuphub.com/en/catalog/magic-chess-go-go-global) | GLOBAL | UID + Zone ID (text) | 13 | core |
| [Honor of Kings](https://packetuphub.com/en/catalog/honor-of-kings) | GLOBAL | UID | 12 | core |
| [Delta Force](https://packetuphub.com/en/catalog/delta-force) | GLOBAL | UID | 10 | core |
| [Genshin Impact](https://packetuphub.com/en/catalog/genshin-impact-global) | GLOBAL | UID + Server (Asia, America, Europe, TW/HK/MO) | 7 | core |
| [Where Winds Meet](https://packetuphub.com/en/catalog/where-winds-meet) | GLOBAL | UID | 10 | core |
| [Whiteout Survival](https://packetuphub.com/en/catalog/whiteout-survival) | GLOBAL | UID | 8 | core |
| [Kingshot](https://packetuphub.com/en/catalog/kingshot) | GLOBAL | UID | 6 | core |
| [GOV: Nikke](https://packetuphub.com/en/catalog/goddess-of-victory-nikke) | GLOBAL | UID + Server (SEA, Global, NA, JP, KR) | 9 | core |
| [8 Ball Pool](https://packetuphub.com/en/catalog/8-ball-pool) | GLOBAL | UID | 8 | core |
| [Blood Strike](https://packetuphub.com/en/catalog/blood-strike-global) | GLOBAL | UID | 9 | core |
| [Arena Breakout](https://packetuphub.com/en/catalog/arena-breakout) | GLOBAL | UID | 6 | core |
| [Honkai Star Rail](https://packetuphub.com/en/catalog/honkai-star-rail) | GLOBAL | UID + Server (Asia, America, Europe, TW/HK/MO) | 7 | core |
| [Wuthering Waves](https://packetuphub.com/en/catalog/wuthering-waves) | GLOBAL | UID + Server (SEA, Asia, America, Europe, HMT) | 7 | core |
| [Zenless Zone Zero](https://packetuphub.com/en/catalog/zenless-zone-zero) | GLOBAL | UID + Server (Asia, America, Europe, TW/HK/MO) | 7 | core |
| [Racing Master](https://packetuphub.com/en/catalog/racing-master-sea) | SEA | UID | 12 | core |
| [Free Fire](https://packetuphub.com/en/catalog/free-fire-my) | MY | UID | 7 | conditional_region |
| [Free Fire](https://packetuphub.com/en/catalog/free-fire-sg) | SG | UID | 7 | conditional_region |
| [Free Fire](https://packetuphub.com/en/catalog/free-fire-th) | TH | UID | 9 | conditional_region |
| [EA Sports FC](https://packetuphub.com/en/catalog/ea-sports-fc-mobile-my) | MY | UID | 12 | conditional_region |
| [EA Sports FC](https://packetuphub.com/en/catalog/ea-sports-fc-mobile-sg) | SG | UID | 14 | conditional_region |
| [Valorant](https://packetuphub.com/en/catalog/valorant-th) | TH | UID | 6 | conditional_region |
| [Valorant](https://packetuphub.com/en/catalog/valorant-sg) | SG | UID | 6 | conditional_region |
| [Roblox (Robux)](https://packetuphub.com/en/catalog/roblox-robux-username) | GLOBAL | Username | 8 | conditional_username |

## Implementation and checks

- Staging: added 8 original games as inactive so 21 selected games are configurable together; 11 older candidate games remain inactive and untouched. Inserted 230 inactive package rows, `price=0`, `price_usd=NULL` deliberately as unpriced TEST drafts. Do not enable these. No actual purchase or wallet test. Production: existing 8 active and 13 inactive games and all 9 old active packages unchanged; no unpriced packages copied to production.
- Configured all 21 game settings on staging; applied seven safe settings changes on production (MLBB/Magic Chess Zone ID labels; Genshin, NIKKE, Honkai, Wuthering Waves, ZZZ server dropdowns). Existing verification flags unchanged, supplier disabled. UI test of exact deployed `chooseGame` in a Node VM with staging DB settings and the 230 fixture titles: all 21 forms passed required/hidden/dropdown options/reset and region-labelled package selections. No real order, full browser transaction, or authenticated supplier validation claimed.
- Numeric zone field for MLBB/Magic Chess; UID-only for PUBG, HoK, Delta Force, Where Winds Meet, Blood Strike, Arena Breakout, Whiteout, Kingshot, 8 Ball Pool and Racing Master. The public provider's server labels are display options pending exact accepted API zone values. NIKKE options based on game's published server list and supplier UID+server format; review exact values with PacketUP before activation. Roblox must use username, not a numeric ID, and needs a clear username label and product eligibility validation before activation.
- Free Fire, EA FC and Valorant regions are **package-level** choices, not zone IDs. Title suffix (e.g. `475 VP — TH`) disambiguates order matching and preserves a distinct SKU per region. Current customer UI provides a package dropdown; a dedicated region selector could later filter these packages, but never pass that region as API `zone` when product has no `zone_label`. Do not infer account region from Myanmar location, and do not auto-route previous regionless Free Fire 100 Diamonds. The region drafts cover only reviewed SEA product variants (not automatically compatible with Myanmar accounts).
- Skip first-recharge, discounted duplicate, temporary unavailability, timed/preorder, loot-chance products and unclear special variants for first release. Standard explicit monthly/weekly passes may remain candidates subject to eligibility.
- Before supplier activation, use owner-authenticated catalog: `GET /v1/products` only. Match exact product+denomination+region+kind, verify available, check decimal USD cost and unique exact SKU, zone_label presence and accepted value, and make a distinct mapping per package. Reject ambiguous matches; no automatic guessing. Only after real prices and mapping tests, move the approved package rows into production and turn on buyability. Preserve existing orders, wallet, supplier-disabled state. Validate in staging that UID-only requests cannot send an unexpected zone (current backend allows a nonblank optional server_id; harden before auto fulfillment) and that server/region checks fail before any wallet debit. API player checks require orders:write; read-only key cannot perform them. No calls to order/create, player-check, webhook or balance funding are part of catalog export.
- Existing frontend labels Player ID, including Roblox; do not publish Roblox before adapting username label and verifying username-specific order flow. The public catalog is a reference, not a promise of delivery.
