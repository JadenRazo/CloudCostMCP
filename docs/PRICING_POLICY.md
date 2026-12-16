# Pricing policy and source register

Reviewed on 2026-12-14 for the 2.0 migration. This is a conservative engineering position, not legal advice and not legal clearance. Rights depend on the applicable agreement, region, product and use. Counsel or the provider must resolve the open questions below. Public does not mean redistributable, and nothing here assumes it does.

## What was read

The provider pages below were fetched and read on 2026-12-14. Short documents were read in full. Long ones (AWS Service Terms, Google Cloud Terms and Service Specific Terms) were searched by keyword, so a relevant clause could have been missed. Earlier versions of the terms were not compared. No provider was contacted.

| Source | Pages read, with the date each page shows |
| --- | --- |
| AWS Price List Bulk API | [Bulk API](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/using-the-aws-price-list-bulk-api.html), [manual download](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/using-the-aws-price-list-bulk-api-fetching-price-list-files-manually.html), [file format](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/reading-service-price-list-file-for-services.html) (undated), [Site Terms](https://aws.amazon.com/terms/) (June 4, 2025), [Customer Agreement](https://aws.amazon.com/agreement/) (October 29, 2026), [IP License](https://aws.amazon.com/legal/aws-ip-license-terms/) (October 27, 2025), Trademark Guidelines (November 5, 2026), and the disclaimer field inside the offer index |
| Azure Retail Prices API | [Retail Prices overview](https://learn.microsoft.com/en-us/rest/api/cost-management/retail-prices/azure-retail-prices) (undated), [Microsoft APIs Terms of Use](https://learn.microsoft.com/en-us/legal/microsoft-apis/terms-of-use) (October 2025), [Microsoft Terms of Use](https://www.microsoft.com/en-us/legal/terms-of-use) (February 7, 2022), Azure Legal Information (April 2023) |
| Google Cloud Billing Catalog API | [Catalog how-to](https://docs.cloud.google.com/billing/v1/how-tos/catalog-api), REST reference and discovery document, [Google APIs Terms of Service](https://developers.google.com/terms) (November 9, 2021), [Google Cloud Terms](https://cloud.google.com/terms) (December 4, 2026), [service terms](https://cloud.google.com/terms/service-terms), quota page |
| gcosts mappings | [Pinned revision](https://github.com/Cyclenerd/google-cloud-pricing-cost-calculator/tree/ac8edd2734343d1f43a759694c7a3569cea6931f), its LICENSE and build/mapping.csv |

## What the sources say, by use

No provider page names the terms that govern its price data. Each row below records what the pages say and where they are silent. "Open" means no page read answers the question.

| Use | AWS | Azure | Google |
| --- | --- | --- | --- |
| A user's own process requests prices directly | The documentation gives the public file URLs and says the files can be downloaded manually. They answer without credentials. Which terms bind a user with no AWS account is open; the Site Terms license excludes "data mining, robots, or similar data gathering and extraction tools" and it is not stated whether the pricing host is part of the AWS Site. | The documentation says the API "gives you an unauthenticated experience" and can "help you create your own tools for internal analysis and price comparison across SKUs and regions". No governing terms and no rate limit are named. | Possible only with the caller's own API key from a Google Cloud project, so some Google Cloud agreement has been accepted. The APIs Terms say developer credentials "may not be embedded in open source projects". |
| Holding a response in memory for one calculation | Not addressed. The documentation tells readers to download and process the files. | Not addressed. The APIs Terms, if they apply, allow copies "as necessary to enable an intended usage scenario". | The APIs Terms §5(e), if they apply to this content, bar keeping cached copies "longer than permitted by the cache header". The header was not observed because no key was used. |
| Disk cache, history, backups | Open. No retention rule found. | Restricted if the APIs Terms apply: no scraping, building databases or copies beyond what the scenario needs. | Restricted under §5(e) if it applies: no permanent copies or databases. |
| Shipping raw or normalized tables in a package, repository, artifact or image | Restricted if the files are AWS Content (IP License §4: no distribution or derivative works) or contents of the AWS Site (no reproduction for commercial purposes). Whether they are either is open. No page permits redistribution. | Restricted if the APIs Terms apply (§3(b): no redistribution, resale or sublicensing of data obtained through the APIs) or the Microsoft Terms of Use apply (personal, non-commercial; no copying or distribution). | Restricted under §5(e) if it applies (no distribution or public display to third parties). No redistribution grant found. |
| Showing one looked-up rate to the user | Consistent with the stated purpose of the files; no explicit grant. | Consistent with "internal analysis"; no explicit grant. | Open. |
| Derived estimates, cross-provider comparison, exported reports | Cost analysis tooling is a stated purpose. Cross-provider comparison and exports are not addressed, and IP License §4 bars derivative works of AWS Content. Open. | The documentation's own example is comparison "across SKUs and regions", not across providers. The APIs Terms §3(b) bar using API data "for the purpose of migrating Customers away from a Microsoft Offering unless approved by Customers" and for advertising or marketing. Whether a cost comparison reaches that clause is open. | A 2018 Google blog post names estimating costs with existing cost tools as a purpose. §5(e) bars derivative works of returned content absent permission. Open. |
| Commercial use, paid product, hosted service | Site Terms exclude "resale or commercial use of the AWS Site or its contents". Resale of AWS Content is barred. Commercial use of a tool that only reads the files is open. | Microsoft Terms of Use limit use to personal and non-commercial. The APIs Terms license an application offered to customers. Which governs is open. | Google Cloud Terms §3.3 bar reselling or distributing the Services. A hosted service that calls with a central key is not supported by this project. |
| Sending prices or derived output to an AI or MCP client; transcript retention; training | Not addressed in any page read. | Not addressed. | Not addressed. |
| Attribution, notice or disclaimer | None required by any page read. Statements a tool can surface are listed below. | None required. | None required. §5(e) forbids misrepresenting the source or removing notices. |

## Product treatment

| Source | Treatment |
| --- | --- |
| AWS Price List Bulk API | Off by default. With CLOUDCOST_LIVE=aws, the user's process reads the regional offer CSV for the one service and region it needs, extracts the matching on-demand rows in a single streaming pass and discards the file. No credentials. No bundled CSV, fallback table, history or disk cache. Covered rates: EC2, EBS, S3, RDS, NAT gateway, load balancers, the EKS control plane and internet egress. |
| Azure Retail Prices API | Off by default. With CLOUDCOST_LIVE=azure, each lookup is one narrowly filtered query for one meter in one region, the minimum the estimate needs. A paginated answer is treated as ambiguous and not followed. No credentials, no bulk retrieval, no history. Covered rates: virtual machines, managed disks, block blob storage, NAT gateway, load balancer, Application Gateway, the AKS control plane and internet egress. Database meters are not looked up. |
| Google Cloud Billing Catalog API | Off by default and unusable without the user's own restricted GCP_PRICING_API_KEY. No shared, bundled or project-supplied key. Compute Engine machines only, assembled from catalog components with complete pagination. Not exercised against the live API in this review. |
| gcosts mappings | LICENSE and build/mapping.csv match the upstream Git blobs. Machine definitions and adapted code keep attribution in THIRD_PARTY_NOTICES.md. Apache-2.0 covers the author's licensed contributions. It cannot establish rights to independently sourced API data, so only matching rules, specifications, code and notices are retained, never prices. |
| Project mappings, formulas, static FX and assumptions | Project MIT license. Provenance of each historical specification and FX assumption has not been independently established. Hash-allowlisted mappings, calculators without embedded provider rate tables, explicit FX vintage. The mapping files were traced through this repository's history on 2026-12-15. The seven project files (instance, region, storage and resource-type equivalences, and instance specifications) first appear on 2026-03-25 with no recorded source, and hold no prices. The three files under data/gcp first appear on 2026-10-08. THIRD_PARTY_NOTICES.md attributes them to gcosts at the revision it names: the license and mapping.csv as copies, machines.json as an adaptation. History shows when a file entered the repository, not where its contents came from. Where the March figures were taken from is not established, and formulas and FX assumptions were not traced. |
| Operator inputs | Local rate files can contain confidential or contract-restricted information. Use only authorized synthetic, first-party or licensed rates, including the right to display them to the chosen client. Treat all emitted reports accordingly. |

## Output and retention controls

By default all pricing stays local and uses only operator-supplied data. Enabling a provider asserts that you have checked your rights to request prices and produce derived outputs, including comparisons and report exports. The setting cannot grant rights. Commands invoked by an agent are still CLI commands. Consider where their stdout goes.

Direct lookups return local rows only. Resource line items are suppressed when any rate in an estimate came from a live source, including when local disk rates are combined with live compute. Monthly costs and quantities can still permit inference of a rate. Never transfer even an inferred value to third parties without authorization. Live MCP estimates require additional operator approval through CLOUDCOST_MCP_DERIVED=true. Neither public access, aggregation, normalization nor a personal key guarantees permission to send output to an AI service, retain transcripts, train models, sell access or redistribute a dataset.

No price cache or history is opened. Only concurrent identical requests share an unresolved promise, and lookups for one AWS regional file share one pass. Requests use no-store, bounded readers, fixed HTTPS origins and no redirects. Responses are discarded after the calculation. Nothing is retried automatically; an HTTP 429 is reported to the user, who decides when to try again. At most four provider connections are open at once. No proxy, mirror or credential is supplied by the project. External clients can store logs and exports independently. Do not enable cloud access in shared or hosted deployments without independent rights and a security review.

## Statements about accuracy a user should know

- AWS, in every price file: "This pricing list is for informational purposes only. All prices are subject to the additional terms included in the pricing pages on http://aws.amazon.com." The documentation adds that if a price list file and a service pricing page differ, "AWS charges the prices on the service pricing page", and that price list files can change at any time.
- Azure: USD prices are "Microsoft retail prices" without discount, for the commercial cloud only. Negotiated prices and the charges on a bill can differ.
- Google: catalog pricing can be up to 12 hours old, and Spot prices can change daily.
- This project: every figure is an estimate of the parsed, modeled scope. Free allowances, taxes, negotiated terms, requests, retrieval and other unmodeled usage are not included.

## Delivery controls

Version 2 removes the refresh, recovery, auto-merge, golden regeneration and live smoke jobs. Dependency health continues. CI and release inspect the tarball allowlist, mapping hashes, compiled JavaScript and textual content, then exercise a clean install. CI uploads the archive it checked. The release job builds its own archive, runs the same checks on it and publishes that one. The repository holds no container definition. Downstream images should copy only a reviewed installation and exclude local rates, keys, caches, examples and build context. Pattern checks cannot prove provenance. Review source, compiled diffs, licenses and mappings manually. Do not lower review gates to silence failures.

Published 1.x packages contain bundled provider tables, and the release/1.x branch keeps those tables with the workflows and scripts that maintained them. Removing them from version 2 changes neither, and both remain open under question 11 below.

## Unresolved rights

None of these is answered by a page read in this review. Each needs the provider's written answer or counsel.

1. AWS: are price list files "AWS Content" under the Customer Agreement and IP License, "contents" of the "AWS Site" under the Site Terms, or neither? This decides caching, redistribution, derived output and commercial use.
2. AWS: which terms bind a user with no AWS account who fetches the files?
3. Azure: do the Microsoft APIs Terms of Use, the Microsoft Terms of Use or something else govern the unauthenticated Retail Prices API? Both candidates restrict redistribution.
4. Azure: does "create your own tools for internal analysis" extend to a tool distributed to the public, and does the clause on migrating customers away from a Microsoft offering reach cross-provider cost comparison?
5. Azure: what is the rate limit? Only undocumented response headers were observed.
6. Google: does APIs Terms §5(e) apply to public list prices from the Catalog API, and what does its cache header permit?
7. Google: which agreement controls Cloud Billing API content?
8. gcosts: whether publishing catalog-derived computed prices is consistent with Google's terms is not addressed upstream. This project ships none of them.
9. All three: is handing a rate or an estimate to a model run by a third party "distribution", "redistribution" or "transfer"? No terms address an AI or MCP client.
10. All three: is any attribution or disclaimer required rather than merely prudent?
11. Older public 1.x packages, their history, forks and mirrors contain provider-derived tables. How should they be handled, under which governing version and effective date?

## Permission requests, unsent

Ask AWS which current price-file terms and API licenses cover anonymous CSV use and whether the IP license permits a cross-cloud tool. Ask Microsoft whether Retail Prices has accompanying terms and which customer consent is needed for comparisons and migrations. Ask Google which agreement controls the Billing Catalog and whether complete pagination and machine assembly are authorized.

For each provider request written answers for free desktop, paid desktop, hosted service and open-source distribution separately.

1. May end users retrieve and process prices locally and compute per-resource, aggregate, comparative and reversible estimates?
2. May a client display an individual rate, export a report, send it to an MCP host or external model, or retain prompts and generated output? Are training and inference treated differently?
3. Which response headers, time limits, geographic constraints, deletion rules and security measures govern temporary memory, disk caching, history and backups?
4. May raw or normalized data and derived tables appear in source, npm, CI artifacts, images, releases or commercial services? What notices, attribution, fees or separate licenses are required?
5. How should older public packages, history, forks and mirrors be handled? Please identify the governing version, effective date and any remediation process.
