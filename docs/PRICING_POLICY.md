# Pricing policy and source register

Reviewed on 2026-12-14 for the proposed 2.0 migration. This is a conservative engineering position. Rights depend on the applicable agreement, region, product and use. Counsel or the provider must resolve uncertain cases. No legal clearance is implied.

## Source decisions

| Source and primary references | Access and remaining uncertainty | Product treatment |
| --- | --- | --- |
| [AWS Bulk API](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/using-the-aws-price-list-bulk-api.html), [file format](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/reading-service-price-list-file-for-services.html), [AWS IP License §§3–4](https://aws.amazon.com/legal/aws-ip-license-terms/) | The regional EC2 CSV can be requested without credentials. The IP license ties use of AWS Content to permitted services and restricts distribution, sublicensing and derivatives unless separate rights apply. The format includes a disclaimer. The live file was inaccessible in this review. Obtain the current file disclaimer and governing terms before activation. | Opt-in local on-demand compute calculation only. No bundled CSV, fallback table, historical rates or public lookup. Confirm applicability to a third-party comparison tool, derived estimates and commercial use. |
| [Azure Retail Prices](https://learn.microsoft.com/en-us/rest/api/cost-management/retail-prices/azure-retail-prices), [API Terms §§2, 3(b)](https://learn.microsoft.com/en-us/legal/microsoft-apis/terms-of-use) | The documentation expressly discusses unauthenticated retrieval for internal analysis and comparing SKUs and regions. Check superseding and accompanying terms. If the API Terms govern, (3) covers customer approval for migration away, (4)–(6) address copying and minimum use, (12) addresses advertising and (14) restricts redistribution, resale and sublicensing, including API data. | Only narrowly filtered VM requests for approved local analysis. No data resale, public rates, marketing or unauthorized migration advice. Confirm cross-cloud, customer-facing, paid and AI use separately. |
| [Google Billing Catalog](https://docs.cloud.google.com/billing/v1/how-tos/catalog-api), [API Terms §5(e)](https://developers.google.com/terms), [Cloud agreement §3.3](https://cloud.google.com/terms), [service terms](https://cloud.google.com/terms/service-terms) | Catalog access uses a local restricted key. Where applicable, §5(e) restricts permanent copies, caching beyond headers, modification, distribution, public display and derivatives absent permission or legal rights. Cloud terms separately restrict copying or reselling services. Which terms govern the account and the catalog content requires confirmation. No general redistribution grant identified. | No bundled catalog or centralized key. Opt-in Compute Engine retrieval uses complete pagination and whole-machine composition. Confirm derived-output permission and quotas first. |
| [gcosts mappings at the pinned revision](https://github.com/Cyclenerd/google-cloud-pricing-cost-calculator/tree/ac8edd2734343d1f43a759694c7a3569cea6931f) | LICENSE and build/mapping.csv match the upstream Git blobs. Machine definitions and adapted code retain attribution. Apache-2.0 covers licensed contributions. It cannot establish rights to independently sourced API data. | Retain only matching rules, specifications, code and notices. Review any additions. |
| Project mappings, formulas, static FX and assumptions | Project MIT license. Provenance of each historical specification and FX assumption has not been independently established. | Hash-allowlisted mappings, calculators without embedded provider rate tables, explicit FX vintage. Audit mapping origins before release. |
| Operator inputs | Local price files can contain confidential or contract-restricted information. | Use only authorized synthetic, first-party or licensed rates, including rights to display them to the chosen client. Treat all emitted reports accordingly. |

## Output and retention controls

By default all pricing stays local and uses only operator-supplied data. Enabling a provider asserts that you have checked rights to request prices and produce derived outputs, including comparisons and report exports. This setting cannot grant rights. Commands invoked by an agent are still CLI commands. Consider where their stdout goes.

Direct lookups return local rows only. Resource line items from live sources are suppressed, including when local disk rates are combined with live compute. Monthly costs and quantities can still permit inference of a rate. Never transfer even an inferred value to third parties without authorization. Live MCP estimates require additional operator approval via environment. Neither public access, aggregation, normalization nor a personal key guarantees permission to send output to an AI service, retain transcripts, train models, sell access or redistribute a dataset.

No price cache or history is opened. Only concurrent identical requests share an unresolved promise. Requests use no-store, bounded readers and fixed HTTPS origins. Successful responses are discarded after calculation. No proxy, mirror or credential supplied by the project. External clients can store logs and exports independently. Do not enable cloud access in shared or hosted deployments without independent rights and a security review.

## Delivery controls

The proposal removes refresh, recovery, auto-merge, golden regeneration and live smoke jobs. Dependency health continues. CI and release inspect the tarball allowlist, mapping hashes, compiled JavaScript and textual content, then exercise a clean install. CI uploads that checked archive. Release publishes those same checked bytes in its own job. No container definition was found on the reviewed branch. Downstream images should copy only a reviewed installation and exclude local rates, keys, caches, examples and build context. Pattern checks cannot prove provenance. Review source, compiled diffs, licenses and mappings manually. Do not lower review gates to silence failures.

## Permission requests, unsent

Ask AWS which current price-file terms and API licenses cover anonymous CSV use and whether the IP license permits a cross-cloud tool. Ask Microsoft whether Retail Prices has accompanying terms and which customer consent is needed for comparisons and migrations. Ask Google which agreement controls the Billing Catalog and whether complete pagination and machine assembly are authorized.

For each provider request written answers for free desktop, paid desktop, hosted service and open-source distribution separately.

1. May end users retrieve and process prices locally and compute per-resource, aggregate, comparative and reversible estimates?
2. May a client display an individual rate, export a report, send it to an MCP host or external model, or retain prompts and generated output? Are training and inference treated differently?
3. Which response headers, time limits, geographic constraints, deletion rules and security measures govern temporary memory, disk caching, history and backups?
4. May raw or normalized data and derived tables appear in source, npm, CI artifacts, images, releases or commercial services? What notices, attribution, fees or separate licenses are required?
5. How should older public packages, history, forks and mirrors be handled? Please identify the governing version, effective date and any remediation process.
