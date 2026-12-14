# Third-party notices

CloudCostMCP code is distributed under the project LICENSE, subject to the following third-party material and the licenses of installed dependencies.

The [gcosts project](https://github.com/Cyclenerd/google-cloud-pricing-cost-calculator/tree/ac8edd2734343d1f43a759694c7a3569cea6931f), copyright 2022–2025 Nils Knieling, is licensed under [Apache License 2.0](data/gcp/LICENSE).

- data/gcp/mapping.csv reproduces build/mapping.csv at that revision.
- data/gcp/machines.json contains selected machine definitions adapted to JSON from build/gcp.yml.
- src/pricing/gcp/catalog.ts adapts the mapping and component logic to TypeScript. This version limits processing to requested machines, validates components and removes snapshot generation. The bundled JavaScript includes this adaptation.

These notices cover licensed contributions. The project license and the mapping license grant no rights on behalf of cloud providers. Provider names identify supported services. No endorsement is implied.
