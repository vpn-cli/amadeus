# Help search report

This file is generated. Do not edit it by hand.
To make it again, run `pnpm -C apps/server help-search-report` with the option `--write`.
The help articles and the queries are demo data. They are not the policy of a real shop.

This report gives the hit rate and the retrieval time of the help retriever on the labeled query set.

## Data

- Corpus: `apps/server/config/help/articles.json`, 21 articles.
- Query set: `apps/server/config/help/queries.json`, 50 queries. 42 queries expect an article, and 8 queries expect `none`.
- Retriever: `bm25-lexical`, k1 = 1.2, b = 0.75, title weight = 3, minimum score = 2.75. It uses no model and no network.

## Hit rate

The retriever gives a maximum of 3 articles for each query.
A query that expects an article is a hit at 1 if the first result is that article.
It is a hit at 3 if that article is in the first 3 results.
A query that expects `none` is a hit at 1 and at 3 only if the retriever gives no result.

| Queries | Hit rate at 1 | Hit rate at 3 | n |
| --- | ---: | ---: | ---: |
| All | 68.0 % (34 of 50) | 74.0 % (37 of 50) | 50 |
| Expect an article | 64.3 % (27 of 42) | 71.4 % (30 of 42) | 42 |
| Expect `none` | 87.5 % (7 of 8) | 87.5 % (7 of 8) | 8 |

## Misses at 1

Each query in this table is not a hit at 1.

| Query id | Expected | First 3 results |
| --- | --- | --- |
| q01 | delivery-time | no result |
| q03 | courier-partners | no result |
| q04 | courier-partners | no result |
| q05 | delivery-charges | cash-on-delivery, delivery-charges |
| q07 | order-tracking | no result |
| q11 | order-cancellation | no result |
| q13 | return-window | failed-payment, missed-delivery, order-cancellation |
| q17 | refund-time | failed-payment |
| q19 | damaged-or-wrong-item | charger-warranty |
| q20 | damaged-or-wrong-item | return-window |
| q22 | payment-methods | cash-on-delivery |
| q24 | cash-on-delivery | payment-methods, cash-on-delivery |
| q26 | failed-payment | delivery-charges |
| q35 | warranty-claim | keyboard-warranty, return-window, warranty-claim |
| q38 | account-password | no result |
| q46 | none | payment-methods |

## Retrieval time

| Median (ms) | p90 (ms) | n (searches) |
| ---: | ---: | ---: |
| 0.009 | 0.018 | 2500 |

- Run date: 2026-12-25.
- Machine: Node.js v24.24.0, win32, x64, AMD Ryzen 7 6800H with Radeon Graphics.

One sample is the time of 1 awaited search for 1 query, with a limit of 3 results.
First, the command does 1 round through all queries with no measurement.
Then it does 50 rounds with measurement, so n is 50 queries times 50 rounds.
The median and the p90 use the nearest-rank method on the sorted samples.

## Limits

- The roadmap gives no target value for these numbers, so this report gives none.
- One agent wrote the articles, the queries and the retriever, so the query set is not an independent test.
- The minimum score of the retriever was selected with this query set.
- The time is the time of the retriever only.
- A turn that calls `search_help` also makes a second LLM request, and this report does not measure it.
