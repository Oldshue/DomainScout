# Sale Watch fast snapshot trends — production result

Verified on `hamps-Mac-mini.local` against production on 2026-12-16 CST (2026-12-17 UTC).

## Delivery

- Primary implementation: [PR #628](https://github.com/Oldshue/DomainScout/pull/628)
- Expiry text correction: [PR #629](https://github.com/Oldshue/DomainScout/pull/629)
- Majority-expired cohort correction: [PR #630](https://github.com/Oldshue/DomainScout/pull/630)
- Production code commit: `322929f5d623b4b1aac8e99c8dedac6c6704bd81`
- GitHub release gate: [run 49957320579](https://github.com/Oldshue/DomainScout/actions/runs/49957320579), success
- Railway deployment: `b3cf9e02-85ef-41f6-9280-dc797d481c17`, `SUCCESS`
- Production URL: <https://domainscout-production-ea0f.up.railway.app/?stream=_sale_trends>

`GET /api/sale-watch/trends` now reads the boot-loaded daily snapshot and ledger-derived words entirely in memory. Startup no longer schedules the `trendsOnly` search-document backfill or trend-summary materialization over `sale_watch_search_docs`.

## Production acceptance

All measurements include the public HTTPS round trip from the mini and use the authenticated production route.

| Request | HTTP | Latency | Keywords | Matched current rows | Coverage | Expired cohort present |
|---|---:|---:|---:|---:|---|---|
| `days=30&limit=15` | 200 | 499.9 ms | 15 | 20,618 | complete | no |
| `days=30&tld=com&limit=15` | 200 | 504.9 ms | 15 | 17,536 | complete | no |
| `days=30&scope=built&tld=com&limit=15` | 200 | 453.1 ms | 15 | 6,073 | complete | no |
| `days=30&sort=lift&limit=15` | 200 | 348.4 ms | 15 | 20,618 | complete | no |

The source snapshot contains 21,381 raw 30-day aftermarket rows. The seller view truthfully returns 20,618 after removing current-window expired-page noise and other indexed quality exclusions. The formerly visible same-label expiry batch is absent from every acceptance response.

Production default-scope venue counts after filtering: Afternic 11,852; HugeDomains 2,414; DomainMarket 1,879; Atom 1,275; 4.cn 831; Sedo 567; Dan 496; Juming 406; BuyDomains 259; Efty 165; GoDaddy NameFind 156; BrandBucket 74. The response also retains the smaller attributed venues.

An unauthenticated production request returned HTTP 401 with `{"error":"Unauthorized"}`. The MCP `tools/list` descriptor is 2,056 bytes against the 7,168-byte budget.

Startup logs contain no Sale Watch trends backfill, trend-summary materialization, or trend-related SQLite lock error. Four `database is locked` lines were emitted by the separate CT launch tailer; they are not from the removed Sale Watch startup path and are recorded here rather than misreported as a globally lock-free boot.

## Top 15 30-day `.com` end-user sales keywords

| Keyword | Sales | Built | Lift | Top venues | Examples |
|---|---:|---:|---:|---|---|
| home | 46 | 20 | 1.59x | Afternic, DomainMarket, Atom, GoDaddy NameFind, HugeDomains, BuyDomains | homegrowncustoms.com, flow-home.com, dubaihomefinance.com |
| world | 41 | 17 | 2.73x | Afternic, DomainMarket, Atom, Dan, HugeDomains, BuyDomains | worldtiredirect.com, baldingsworld.com, myworldmarketplace.com |
| service | 43 | 12 | 2.87x | Afternic, DomainMarket, Atom, Dan, Dynadot Parking, HugeDomains | sacramentoplumbingservice.com, roofingseoservice.com, hilltreeservice.com |
| art | 37 | 15 | 2.64x | DomainMarket, Afternic, HugeDomains, Atom, Dan | artbricks.com, fineartlease.com, fineartgalleries.com |
| group | 40 | 9 | 1.38x | Afternic, DomainMarket, HugeDomains, BuyDomains, Atom | thesoulgroup.com, northwardgroup.com, piranhagroup.com |
| club | 33 | 14 | 1.74x | Afternic, DomainMarket, HugeDomains, Atom, Dan | wisewomanclub.com, ultravioletclub.com, sealbeachclub.com |
| pro | 31 | 13 | 1.29x | Afternic, Atom, DomainMarket, BuyDomains, HugeDomains, Nameify | doomsdaypro.com, pro-fence.com, tryproactive.com |
| free | 28 | 14 | 2.33x | Afternic, HugeDomains, Atom, DomainMarket, AfterMarket.pl, BuyDomains | thebreathfree.com, proudfree.com, practicetestfree.com |
| care | 37 | 9 | 2.85x | DomainMarket, Afternic, HugeDomains, Atom, Dan, Sedo | homecaretucson.com, pulsecarehub.com, weekenddentalcare.com |
| best | 31 | 11 | 1.82x | Afternic, DomainMarket, Atom, BuyDomains, GoDaddy NameFind, HugeDomains | sendbestoffer.com, bestviolin.com, bestchristmaslights.com |
| hub | 26 | 12 | 1.73x | Afternic, HugeDomains, DomainMarket, Atom | cocainehub.com, precasthub.com, snippingtoolshub.com |
| open | 26 | 13 | 1.86x | Afternic, HugeDomains, Atom, DomainMarket, Sedo | opentoolkit.com, openpremise.com, theopenagents.com |
| services | 31 | 10 | 1.72x | Afternic, DomainMarket, Atom, HugeDomains | sigmahomeservices.com, technicalfoamservices.com, automobilelocksmithservices.com |
| health | 28 | 12 | 1.65x | Afternic, DomainMarket, HugeDomains, Atom, BuyDomains | healthinsurancemom.com, volarhealth.com, health-map.com |
| china | 41 | 1 | 6.83x | Afternic, DomainMarket, 4.cn, Juming | titan-china.com, chinacolour.com, chinamemo.com |

## Top 15 breakout lift keywords

`NEW` means the current equal 30-day window has observations and the complete prior 30-day window has zero.

| Keyword | Recent | Prior | Lift | Built | Examples |
|---|---:|---:|---|---:|---|
| wall | 12 | 0 | NEW | 2 | praywall.com, uniquewallart.com, ninthwall.com |
| gene | 9 | 0 | NEW | 1 | gene.pro, humanoidgene.com, mygenewellness.com |
| nebraska | 9 | 0 | NEW | 1 | nebraskavacationrentals.com, nebraskadroneagency.com, nebraskadronephotography.com |
| architects | 8 | 0 | NEW | 7 | architectsblackpool.net, architectsyorkshire.net, architectsblackpool.com |
| association | 8 | 0 | NEW | 3 | directorsassociation.com, roofersassociation.com, rooferassociation.com |
| keith | 8 | 0 | NEW | 0 | keithurbanboston.com, keithurbancharlotte.com, keithurbancincinnati.com |
| yorkshire | 7 | 0 | NEW | 6 | architectsyorkshire.net, architectyorkshire.net, architectsyorkshire.online |
| ham | 7 | 0 | NEW | 3 | fredlatham.com, hamday.com, chathamcourt.com |
| quantum | 7 | 0 | NEW | 3 | quantumpickleball.com, myquantumhealth.com, quantum.energy |
| vpn | 7 | 0 | NEW | 3 | echovpn.app, vpnland.com, hitvpn.com |
| blood | 7 | 0 | NEW | 2 | monitorbloodpressure.com, campredblood.com, bloodorchids.com |
| hit | 7 | 0 | NEW | 2 | hitrip.pro, hitvpn.com, cryptomegahit.com |
| university | 7 | 0 | NEW | 2 | universityhospitalcincinnati.com, harvestuniversity.com, theuniversitytimes.com |
| airport | 7 | 0 | NEW | 1 | greenairportservice.com, airportchauffeurservice.com, marthasvineyardairport.com |
| electro | 7 | 0 | NEW | 1 | electroflex.com, electrocastle.com, electrocave.com |

## Verification performed

- Focused snapshot, API, startup, auth, expiry, venue, lift, TLD-weight, UI, and descriptor tests passed.
- A synthetic 65,000-row cold in-memory projection completed in 79.2 ms on the mini.
- The complete `npm test` production gate passed on the mini after each production-discovered correction.
- GitHub independently passed the complete release gate on the final code SHA.
- Railway reported the exact final code deployment `SUCCESS` before live requests were measured.
