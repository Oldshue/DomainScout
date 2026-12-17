# Sale Watch Trends word segmentation — production result

Verified from `hamps-Mac-mini.local` against production on 2026-12-16 CST (2026-12-17 UTC).

## Delivery

- Segmentation fix: [PR #632](https://github.com/Oldshue/DomainScout/pull/632)
- Acceptance-found cold-path optimization: [PR #633](https://github.com/Oldshue/DomainScout/pull/633)
- Final production commit: `33cc4820d1acf868e36d71d6e3658427b2b6dc1d`
- GitHub release gate: [run 49962141208](https://github.com/Oldshue/DomainScout/actions/runs/49962141208), success
- Railway deployment: `d4f44d49-984f-48f7-9113-7f19cfe68083`, `SUCCESS`
- Production URL: <https://domainscout-production-ea0f.up.railway.app/?stream=_sale_trends>

`snapshotWords` now retains an existing strict `derived.words` parse, otherwise reuses the exact `nameTerms` output already persisted in `row.search.name`, with a direct `nameTerms(row.domain).segments` fallback for legacy rows lacking both. Extracted words are memoized per snapshot behind a `WeakMap`, so a replacement snapshot releases its cache. Explicit `q` filters use exact tokens and return a matching keyword with one current sale; they do not substring-match a shorter stem inside a longer word.

## Performance and tests

- Production-shaped 65,000-row benchmark (37,700 rows / 58% with empty strict derivation): **148.26 ms cold**, **0.039 ms warm**, 74.82 MiB bounded heap delta.
- Focused Sale Trends/search/ledger/MCP suite: 65 passed.
- Full `npm test` production gate passed twice on the mini, including after the acceptance-found optimization.
- GitHub independently passed the full release gate on the final merge commit.
- The compact MCP route-index budget remained below 7 KB.

The first request to the newly deployed process was the `scope=all&q=robotics` request below and completed in 717.8 ms. A seller-scope request made while the container was concurrently active measured 2,193.2 ms; three immediate acceptance repeats returned the identical result in 335.9 ms, 271.2 ms, and 149.5 ms. The recorded accepted seller latency is 335.9 ms.

## Live acceptance

All calls used Railway-injected authentication without printing the token.

| Request | HTTP | Accepted latency | Result |
|---|---:|---:|---|
| `days=30&scope=all&q=robotics` | 200 | 717.8 ms cold | 6 departures, 4 seller sales, 3 built |
| `days=30&scope=sellers&q=robotics` | 200 | 335.9 ms | 4 seller sales, 3 built |
| `days=30&limit=15` | 200 | 624.7 ms | 15 clean keywords; no `dominus` |
| `days=30&scope=built&tld=com&limit=15` | 200 | 542.9 ms | 15 buyer-built `.com` keywords |

Both robotics responses were sourced from `daily-snapshot-ledger-words` through indexed day `2026-12-16`.

### Exact live `robotics` results

| Scope | Current | Seller sales | Built | Prior | Returned examples |
|---|---:|---:|---:|---:|---|
| All departures | 6 | 4 | 3 | 6 | `argosrobotics.com`, `coffeerobotics.com`, `tinyrobotics.com`, `dronerobotics.com`, `mutantrobotics.com` |
| End-user sellers | 4 | 4 | 3 | 6 | `argosrobotics.com`, `coffeerobotics.com`, `tinyrobotics.com`, `robotics.shopping` |

### Exact live default Top 15

`global`, `home`, `agent`, `design`, `system`, `health`, `world`, `service`, `art`, `free`, `media`, `best`, `care`, `life`, `pro`. The response contained no `dominus` keyword.

### Exact live Top 15 buyer-built `.com` results

| Rank | Keyword | Built `.com` | Seller sales in `.com` | Prior built | Returned examples |
|---:|---|---:|---:|---:|---|
| 1 | global | 39 | 54 | 10 | `globalbanking360.com`, `globalbankingwithoutbanks.com`, `globalbasemoney.com`, `globalcapitalmarketsystem.com`, `globalcentralbankingsystem.com` |
| 2 | system | 28 | 31 | 3 | `globalcapitalmarketsystem.com`, `globalcentralbankingsystem.com`, `globaldigitalbankingsystem.com`, `globaldigitaltwinsystem.com`, `globaldigitalwalletsystem.com` |
| 3 | home | 24 | 58 | 25 | `homefinder-sy.com`, `homegrowncustoms.com`, `flow-home.com`, `dubaihomefinance.com`, `sigmahomeservices.com` |
| 4 | agent | 20 | 31 | 11 | `agentplatforms.com`, `agentcoffee.com`, `arcticagent.com`, `agenticfinance360.com`, `agenticpayments360.com` |
| 5 | free | 19 | 37 | 7 | `thebreathfree.com`, `proudfree.com`, `thefreeaitools.com`, `globalfreetradesystem.com`, `globalinterestfreesystem.com` |
| 6 | design | 20 | 48 | 14 | `superyachtinteriordesign.com`, `artfulbydesign.com`, `newstonedesign.com`, `meadedesign.com`, `kitchendesign-inc.com` |
| 7 | book | 17 | 29 | 4 | `bookmynest.com`, `blogmarketingbook.com`, `bookmytripadvisor.com`, `bookmytriponline.com`, `childrensbookcontest.com` |
| 8 | art | 20 | 47 | 8 | `art-db.com`, `artbricks.com`, `artny.com`, `fineartlease.com`, `fineartgalleries.com` |
| 9 | health | 18 | 42 | 10 | `orsohealth.com`, `healthinsurancemom.com`, `volarhealth.com`, `health-map.com`, `sabihealth.com` |
| 10 | pro | 17 | 38 | 14 | `realtybotpro.com`, `bottechpro.com`, `doomsdaypro.com`, `pro-fence.com`, `tryproactive.com` |
| 11 | business | 19 | 26 | 9 | `ohiobusinessinsurance.com`, `halalonlinebusiness.com`, `scaleaibusiness.com`, `myfriskybusiness.com`, `adonaibusiness.com` |
| 12 | open | 17 | 30 | 7 | `opentoolkit.com`, `openpremise.com`, `theopenagents.com`, `globalopenbanking.com`, `globalopenbankingsystem.com` |
| 13 | digital | 16 | 32 | 7 | `yourdigitalraw.com`, `lienzodigital.com`, `digitalassetecosystem.com`, `globaldigitalbankingnetwork.com`, `globaldigitalbankingsystem.com` |
| 14 | media | 18 | 40 | 16 | `nightstandmedia.com`, `okgroupmedia.com`, `justmediakits.com`, `urban-media.com`, `okanaganmedia.com` |
| 15 | world | 18 | 48 | 8 | `worldtiredirect.com`, `baldingsworld.com`, `myworldmarketplace.com`, `worldofroleplay.com`, `familyfunworld.com` |

The `.xyz`, `.shop`, and `.info` zero-weight policy remained active throughout the projection and tests.
