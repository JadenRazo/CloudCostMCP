import { describe, expect, it } from "vitest";
import { mapInstance } from "../../../src/mapping/instance-mapper.js";
import { parts, price, rate, rated, resource } from "../../helpers/rates.js";

// Arithmetic, defaults, notes and failure reasons for the hourly and per-GB
// services. Prices are invented round numbers; see test/helpers/rates.ts.

describe("compute", () => {
  const rows = [
    rate("aws", "compute", "t3.large", 5),
    rate("aws", "compute", "t3.large", 2, "windows"),
    rate("aws", "compute", "t3.large", 0.5, "linux:spot"),
    rate("aws", "compute", "t3.large", 0.25, "linux:reserved-1yr"),
    rate("aws", "storage", "gp3", 7),
    rate("azure", "compute", "Standard_B1s", 1),
    rate("azure", "compute", "Standard_B1s", 2, "windows"),
    rate("gcp", "compute", "e2-standard-2", 3),
  ];

  it("multiplies the hourly rate by the configured monthly hours", async () => {
    const { estimate } = await price(
      rated(rows),
      resource("aws_instance", { instance_type: "t3.large" }),
    );
    expect(estimate.monthly_cost).toBe(3650);
    expect(estimate.yearly_cost).toBe(43800);
    expect(estimate.confidence).toBe("high");
    expect(estimate.pricing_source).toBe("local");
    expect(estimate.breakdown).toEqual([
      {
        description: "t3.large compute (730h/month)",
        unit: "Hrs",
        quantity: 730,
        unit_price: 5,
        monthly_cost: 3650,
      },
    ]);
    const half = await price(
      rated(rows, { pricing: { monthly_hours: 365 } }),
      resource("aws_instance", { instance_type: "t3.large" }),
    );
    expect(half.estimate.monthly_cost).toBe(1825);
    expect(half.estimate.breakdown[0].description).toBe("t3.large compute (365h/month)");
  });

  it("reads the size from each provider's attribute", async () => {
    const azure = await price(
      rated(rows),
      resource("azurerm_linux_virtual_machine", { vm_size: "Standard_B1s" }),
    );
    expect(azure.estimate.monthly_cost).toBe(730);
    const gcp = await price(
      rated(rows),
      resource("google_compute_instance", { machine_type: "e2-standard-2" }),
    );
    expect(gcp.estimate.monthly_cost).toBe(2190);
    const none = await price(rated(rows), resource("aws_instance", {}));
    expect(none.estimate).toBeUndefined();
    expect(none.missing).toBe("Missing compute instance type. Resolve attributes.");
  });

  it("uses the operating system and the pricing model as the rate variant", async () => {
    const windows = await price(
      rated(rows),
      resource("aws_instance", { instance_type: "t3.large", os: "Windows" }),
    );
    expect(windows.estimate.monthly_cost).toBe(1460);
    const byType = await price(
      rated(rows),
      resource("azurerm_windows_virtual_machine", { vm_size: "Standard_B1s" }),
    );
    expect(byType.estimate.monthly_cost).toBe(1460);
    const spot = await price(
      rated(rows, { pricing: { pricing_model: "spot" } }),
      resource("aws_instance", { instance_type: "t3.large" }),
    );
    expect(spot.estimate.monthly_cost).toBe(365);
    const reserved = await price(
      rated(rows, { pricing: { pricing_model: "reserved-1yr" } }),
      resource("aws_instance", { instance_type: "t3.large" }),
    );
    expect(reserved.estimate.monthly_cost).toBe(182.5);
  });

  it("reports the exact missing row instead of falling back to another variant", async () => {
    const result = await price(
      rated(rows, { pricing: { pricing_model: "reserved-3yr" } }),
      resource("aws_instance", { instance_type: "t3.large" }),
    );
    expect(result.estimate).toBeUndefined();
    expect(result.missing).toBe(
      "Supply aws/us-east-1/compute/t3.large/linux:reserved-3yr in CLOUDCOST_RATES_FILE." +
        " Live lookup covers on-demand compute only.",
    );
    expect(result.breakdown.coverage).toMatchObject({ complete: false, priced: 0, requested: 1 });
  });

  it("adds a root disk line when type and size are declared", async () => {
    const { estimate } = await price(
      rated(rows),
      resource("aws_instance", {
        instance_type: "t3.large",
        root_block_device: { volume_type: "gp3", volume_size: 100 },
      }),
    );
    expect(estimate.monthly_cost).toBe(4350);
    expect(estimate.breakdown[1]).toEqual({
      description: "Root disk gp3 (100 GB)",
      unit: "GB-Mo",
      quantity: 100,
      unit_price: 7,
      monthly_cost: 700,
    });
    const flat = await price(
      rated(rows),
      resource("aws_instance", {
        instance_type: "t3.large",
        storage_type: "gp3",
        storage_size_gb: 10,
      }),
    );
    expect(flat.estimate.monthly_cost).toBe(3720);
  });

  it("prices a root disk of undeclared type as general purpose storage and says so", async () => {
    const { estimate } = await price(
      rated(rows),
      resource("aws_instance", { instance_type: "t3.large", storage_size_gb: 50 }),
    );
    expect(estimate.monthly_cost).toBe(3650 + 350);
    expect(estimate.breakdown[1].description).toBe("Root disk gp3 (50 GB)");
    expect(estimate.notes).toContain(
      "Root disk type not declared; priced as gp3 general purpose storage",
    );
  });

  it("leaves the instance unpriced when its root disk has no usable size", async () => {
    for (const attributes of [
      { storage_type: "gp3" },
      { root_block_device: { volume_type: "gp3" } },
      { root_block_device: {} },
      { storage_type: "gp3", storage_size_gb: -1 },
      { storage_size_gb: 0 },
      { storage_size_gb: Number.NaN },
    ]) {
      const result = await price(
        rated(rows),
        resource("aws_instance", { instance_type: "t3.large", ...attributes }),
      );
      expect(result.estimate, JSON.stringify(attributes)).toBeUndefined();
      expect(result.missing).toBe("Specify root disk type and positive size.");
    }
  });

  it("maps the size across providers and grades its confidence", async () => {
    // A direct table entry is exact.
    const direct = mapInstance("t3.large", "aws", "gcp")!;
    const exact = await price(
      rated([rate("gcp", "compute", direct, 2)]),
      resource("aws_instance", { instance_type: "t3.large" }),
      "gcp",
    );
    expect(exact.estimate.provider).toBe("gcp");
    expect(exact.estimate.region).toBe("us-central1");
    expect(exact.estimate.monthly_cost).toBe(1460);
    expect(exact.estimate.confidence).toBe("high");
    expect(exact.estimate.breakdown[0].description).toBe(direct + " compute (730h/month)");

    // No mapping at all: the source size is looked up as written.
    const unknown = await price(
      rated([rate("gcp", "compute", "x9.unknown", 4)]),
      resource("aws_instance", { instance_type: "x9.unknown" }),
      "gcp",
    );
    expect(unknown.estimate.monthly_cost).toBe(2920);
    expect(unknown.estimate.confidence).toBe("low");
    expect(unknown.estimate.notes).toContain(
      "No instance mapping found for x9.unknown (aws -> gcp)",
    );
  });
});

describe("compute tenancy", () => {
  const rows = [rate("aws", "compute", "t3.large", 5)];

  it("prices default tenancy and leaves dedicated tenancy unpriced", async () => {
    const shared = await price(
      rated(rows),
      resource("aws_instance", { instance_type: "t3.large", tenancy: "default" }),
    );
    expect(shared.estimate.monthly_cost).toBe(3650);
    for (const tenancy of ["dedicated", "host", "${var.tenancy}"]) {
      const result = await price(
        rated(rows),
        resource("aws_instance", { instance_type: "t3.large", tenancy }),
      );
      expect(result.estimate).toBeUndefined();
      expect(result.missing).toBe("Dedicated tenancy is not priced. Only default tenancy is.");
    }
  });
});

describe("database", () => {
  const rows = [
    rate("aws", "database", "db.r5.large", 8, "mysql"),
    rate("aws", "database", "db.r5.large", 4, "postgres"),
    rate("aws", "storage", "gp3", 7),
    rate("aws", "storage", "io1", 9),
  ];
  const db = (attributes: object) =>
    resource("aws_db_instance", { instance_type: "db.r5.large", ...attributes });

  it("prices the instance class for the declared engine", async () => {
    const mysql = await price(rated(rows), db({ engine: "mysql" }));
    expect(mysql.estimate.monthly_cost).toBe(5840);
    expect(mysql.estimate.confidence).toBe("high");
    expect(mysql.estimate.breakdown).toEqual([
      {
        description: "db.r5.large DB instance (730h/month)",
        unit: "Hrs",
        quantity: 730,
        unit_price: 8,
        monthly_cost: 5840,
      },
    ]);
    expect((await price(rated(rows), db({ engine: "postgres" }))).estimate.monthly_cost).toBe(2920);
    // No engine declared, as on a replica or a restored database: not guessed.
    for (const attributes of [{}, { engine: " " }, { engine: "" }]) {
      const undeclared = await price(rated(rows), db(attributes));
      expect(undeclared.missing).toBe("Declare the database engine. None is assumed.");
      expect(undeclared.breakdown.coverage?.complete).toBe(false);
    }
    const other = await price(rated(rows), db({ engine: "oracle-ee" }));
    expect(other.missing).toMatch(/^Supply aws\/us-east-1\/database\/db\.r5\.large\/oracle-ee in /);
  });

  it("doubles the instance for Multi-AZ and shows it", async () => {
    const { estimate } = await price(rated(rows), db({ engine: "mysql", multi_az: true }));
    expect(estimate.monthly_cost).toBe(11680);
    expect(estimate.breakdown[0]).toMatchObject({
      description: "db.r5.large DB instance (730h/month) x2 (Multi-AZ)",
      quantity: 1460,
      unit_price: 8,
      monthly_cost: 11680,
    });
    expect(estimate.notes).toContain("Multi-AZ enabled: instance cost multiplied by 2");
  });

  it("reads multi_az as written, so the text false is not Multi-AZ", async () => {
    // A what-if change arrives as text or a number.
    for (const value of ["true", " TRUE ", "1", 1]) {
      const on = await price(rated(rows), db({ engine: "mysql", multi_az: value }));
      expect(on.estimate.monthly_cost, String(value)).toBe(11680);
    }
    for (const value of ["false", "False", "0", 0, false, null, undefined]) {
      const off = await price(rated(rows), db({ engine: "mysql", multi_az: value }));
      expect(off.estimate.monthly_cost, String(value)).toBe(5840);
      expect(off.estimate.notes.join(" "), String(value)).not.toMatch(/Multi-AZ/);
    }
    for (const value of ["maybe", "", "${var.ha}", 2]) {
      const unknown = await price(rated(rows), db({ engine: "mysql", multi_az: value }));
      expect(unknown.missing, String(value)).toBe("Cannot read multi_az. Set it to true or false.");
    }
  });

  it("adds allocated storage at the block storage rate and names the assumption", async () => {
    const { estimate } = await price(rated(rows), db({ engine: "mysql", storage_size_gb: 100 }));
    expect(estimate.monthly_cost).toBe(5840 + 700);
    expect(estimate.breakdown[1]).toEqual({
      description: "DB storage gp3 (100 GB)",
      unit: "GB-Mo",
      quantity: 100,
      unit_price: 7,
      monthly_cost: 700,
    });
    expect(estimate.notes).toContain(
      "DB storage priced at the gp3 block storage rate; database-specific storage rates are not modeled",
    );
    // A supplied row carries no Multi-AZ rate, so the storage is not adjusted and the result says so.
    const multi = await price(
      rated(rows),
      db({ engine: "mysql", storage_size_gb: 100, multi_az: true }),
    );
    expect(multi.estimate.monthly_cost).toBe(11680 + 700);
    const unadjusted =
      "Multi-AZ enabled: storage is priced once at the supplied rate, with no Multi-AZ adjustment";
    expect(multi.estimate.notes).toContain(unadjusted);
    expect(estimate.notes).not.toContain(unadjusted);
    expect(estimate.notes).toContain("No database storage type declared; gp3 assumed");
    const declared = await price(
      rated(rows),
      db({ engine: "mysql", allocated_storage: 10, storage_type: "io1" }),
    );
    expect(declared.estimate.monthly_cost).toBe(5840 + 90);
    expect(declared.estimate.notes.join(" ")).not.toMatch(/storage type declared/);
    const unpriced = await price(
      rated(rows),
      db({ engine: "mysql", storage_size_gb: 10, storage_type: "st1" }),
    );
    expect(unpriced.missing).toMatch(/^Supply aws\/us-east-1\/storage\/st1\/ in /);
  });

  it("does not price a regional Cloud SQL instance as a zonal one", async () => {
    const zonal = await price(rated(rows), db({ engine: "mysql" }));
    for (const availability_type of ["ZONAL", " zonal "]) {
      const same = await price(rated(rows), db({ engine: "mysql", availability_type }));
      expect(same.estimate.monthly_cost).toBe(zonal.estimate.monthly_cost);
    }
    for (const availability_type of ["REGIONAL", "${var.availability}", "", 1]) {
      const regional = await price(rated(rows), db({ engine: "mysql", availability_type }));
      expect(regional.estimate).toBeUndefined();
      expect(regional.missing).toBe(
        "Cloud SQL regional availability is not priced. Only ZONAL instances are.",
      );
    }
  });

  it("takes the engine from a resource type that names it", async () => {
    const { estimate } = await price(
      rated([rate("azure", "database", "Standard_D2s_v3", 2, "postgres")]),
      resource("azurerm_postgresql_flexible_server", { instance_type: "Standard_D2s_v3" }),
    );
    expect(estimate.monthly_cost).toBe(1460);
  });

  it("does not price a database without an instance class", async () => {
    const result = await price(rated(rows), resource("aws_db_instance", { engine: "mysql" }));
    expect(result.missing).toBe("Missing SKU or region. Check parsed resources.");
  });

  it("maps the class and the storage type to the target provider", async () => {
    const target =
      mapInstance("db.r5.large", "aws", "azure") ?? mapInstance("r5.large", "aws", "azure");
    expect(target).toBeTruthy();
    const { estimate } = await price(
      rated([
        rate("azure", "database", target!, 2, "mysql"),
        rate("azure", "storage", "Premium_LRS", 3),
      ]),
      db({ engine: "mysql", storage_size_gb: 10 }),
      "azure",
    );
    expect(estimate.monthly_cost).toBe(1460 + 30);
    expect(estimate.breakdown[1].description).toBe("DB storage Premium_LRS (10 GB)");
  });
});

describe("storage", () => {
  const rows = [
    rate("aws", "storage", "gp3", 0.5),
    rate("aws", "storage", "STANDARD", 0.25),
    rate("azure", "storage", "Premium_LRS", 2),
    rate("gcp", "storage", "pd-ssd", 3),
  ];

  it("prices block volumes by size, with a stated default when the size is absent", async () => {
    const sized = await price(
      rated(rows),
      resource("aws_ebs_volume", { storage_type: "gp3", storage_size_gb: 20 }),
    );
    expect(sized.estimate.monthly_cost).toBe(10);
    expect(sized.estimate.confidence).toBe("high");
    expect(sized.estimate.notes).toEqual([]);
    expect(sized.estimate.breakdown).toEqual([
      {
        description: "Block storage gp3 (20 GB)",
        unit: "GB-Mo",
        quantity: 20,
        unit_price: 0.5,
        monthly_cost: 10,
      },
    ]);
    const unsized = await price(rated(rows), resource("aws_ebs_volume", { storage_type: "gp3" }));
    expect(unsized.estimate.monthly_cost).toBe(4);
    expect(unsized.estimate.notes).toEqual([
      "No storage size specified; defaulting to 8 GB for block volume",
    ]);
  });

  it("prices an EBS volume of undeclared type as gp2, the provider default, and says so", async () => {
    const untyped = resource("aws_ebs_volume", { storage_size_gb: 20 });
    const unrated = await price(rated(rows), untyped);
    expect(unrated.estimate).toBeUndefined();
    expect(unrated.missing).toMatch(/^Supply aws\/us-east-1\/storage\/gp2\/ in /);
    const { estimate } = await price(rated([...rows, rate("aws", "storage", "gp2", 2)]), untyped);
    expect(estimate.monthly_cost).toBe(40);
    expect(estimate.notes).toEqual([
      "No volume type declared; priced as gp2, from the provider default gp2",
    ]);
  });

  it("assumes 100 GB for object storage of undeclared size", async () => {
    const { estimate } = await price(rated(rows), resource("aws_s3_bucket", {}));
    expect(estimate.monthly_cost).toBe(25);
    expect(estimate.breakdown[0].description).toBe("Object storage STANDARD (100 GB)");
    expect(estimate.notes).toEqual([
      "No storage size specified; assuming 100 GB for object storage cost estimate",
    ]);
  });

  it("reads each provider's type and size attributes", async () => {
    const azure = await price(
      rated(rows),
      resource("azurerm_managed_disk", { storage_type: "Premium_LRS", disk_size_gb: 10 }),
    );
    expect(azure.estimate.monthly_cost).toBe(20);
    const gcp = await price(
      rated(rows),
      resource("google_compute_disk", { type: "pd-ssd", size: 10 }),
    );
    expect(gcp.estimate.monthly_cost).toBe(30);
    const s3 = await price(
      rated(rows),
      resource("aws_s3_bucket", { storage_class: "STANDARD", size: 4 }),
    );
    expect(s3.estimate.monthly_cost).toBe(1);
  });

  it("maps the type across providers and never substitutes another class", async () => {
    const mapped = await price(
      rated(rows),
      resource("aws_ebs_volume", { storage_type: "gp3", storage_size_gb: 20 }),
      "azure",
    );
    expect(mapped.estimate.monthly_cost).toBe(40);
    expect(mapped.estimate.breakdown[0].description).toBe("Block storage Premium_LRS (20 GB)");
    const glacier = await price(
      rated(rows),
      resource("aws_s3_bucket", { storage_class: "GLACIER" }),
    );
    expect(glacier.estimate).toBeUndefined();
    expect(glacier.missing).toMatch(
      /^Supply aws\/us-east-1\/storage\/GLACIER\/ in CLOUDCOST_RATES_FILE\./,
    );
  });
});

describe("network", () => {
  const rows = [
    rate("aws", "nat-gateway", "nat", 1),
    rate("aws", "load-balancer", "application", 0.5),
    rate("aws", "load-balancer", "network", 0.25),
    ...parts("aws", { NAT_DATA_GB: 0.5 }),
  ];

  it("prices a NAT gateway as hours plus processed data, assuming 100 GB when undeclared", async () => {
    const { estimate } = await price(rated(rows), resource("aws_nat_gateway", {}));
    expect(estimate.monthly_cost).toBe(780);
    expect(estimate.confidence).toBe("medium");
    expect(estimate.breakdown).toEqual([
      {
        description: "NAT Gateway hourly charge (730h/month)",
        unit: "Hrs",
        quantity: 730,
        unit_price: 1,
        monthly_cost: 730,
      },
      {
        description: "NAT Gateway data processing (100 GB/month)",
        unit: "GB",
        quantity: 100,
        unit_price: 0.5,
        monthly_cost: 50,
      },
    ]);
    expect(estimate.notes).toEqual([
      "Data processing cost estimated at 100 GB/month; provide data_processed_gb attribute for accuracy",
    ]);
  });

  it("uses declared NAT data, including a declared zero, without the estimate note", async () => {
    const ten = await price(rated(rows), resource("aws_nat_gateway", { data_processed_gb: 10 }));
    expect(ten.estimate.monthly_cost).toBe(735);
    expect(ten.estimate.notes).toEqual([]);
    const zero = await price(rated(rows), resource("aws_nat_gateway", { data_processed_gb: 0 }));
    expect(zero.estimate.monthly_cost).toBe(730);
    expect(zero.estimate.breakdown[1]).toMatchObject({ quantity: 0, monthly_cost: 0 });
    expect(zero.estimate.notes).toEqual([]);
    const bad = await price(rated(rows), resource("aws_nat_gateway", { data_processed_gb: -1 }));
    expect(bad.missing).toBe("Invalid data_processed_gb. Use a number from zero.");
  });

  it("does not price a NAT gateway on its hourly rate alone", async () => {
    const result = await price(
      rated([rate("aws", "nat-gateway", "nat", 1)]),
      resource("aws_nat_gateway", {}),
    );
    expect(result.estimate).toBeUndefined();
    expect(result.missing).toMatch(/^Supply aws\/us-east-1\/component\/NAT_DATA_GB\/ in /);
  });

  it("prices a load balancer's fixed hours by type and says traffic is excluded", async () => {
    const alb = await price(rated(rows), resource("aws_lb", {}));
    expect(alb.estimate.monthly_cost).toBe(365);
    expect(alb.estimate.confidence).toBe("medium");
    expect(alb.estimate.breakdown[0].description).toBe("Load Balancer hourly charge (730h/month)");
    expect(alb.estimate.notes).toEqual([
      "Traffic-based charges (LCU/data processing) are excluded; this is the fixed hourly component only",
    ]);
    const nlb = await price(rated(rows), resource("aws_lb", { load_balancer_type: "network" }));
    expect(nlb.estimate.monthly_cost).toBe(182.5);
    const gwlb = await price(rated(rows), resource("aws_lb", { load_balancer_type: "gateway" }));
    expect(gwlb.missing).toMatch(/^Supply aws\/us-east-1\/load-balancer\/gateway\/ in /);
  });

  it("does not price a load balancer of unread type as an application one", async () => {
    const azure = [...rows, rate("azure", "load-balancer", "application", 2)];
    const gateway = await price(rated(azure), resource("azurerm_application_gateway", {}));
    expect(gateway.estimate.monthly_cost).toBe(1460);
    for (const type of ["azurerm_lb", "google_compute_forwarding_rule"]) {
      const result = await price(
        rated([...azure, rate("gcp", "load-balancer", "application", 2)]),
        resource(type, {}),
      );
      expect(result.estimate).toBeUndefined();
      expect(result.missing).toBe(
        "This load balancer's type cannot be read. It is not priced as an application load balancer.",
      );
    }
    const unread = await price(rated(rows), resource("aws_lb", { load_balancer_type: "" }));
    expect(unread.missing).toBe("Cannot read the load balancer type.");
  });
});

describe("kubernetes", () => {
  const rows = [rate("aws", "kubernetes", "standard", 1), rate("aws", "compute", "t3.large", 2)];

  it("prices the control plane alone when no nodes are declared", async () => {
    const { estimate } = await price(rated(rows), resource("aws_eks_cluster", {}));
    expect(estimate.monthly_cost).toBe(730);
    expect(estimate.confidence).toBe("medium");
    expect(estimate.breakdown).toEqual([
      {
        description: "Kubernetes control plane (730h/month)",
        unit: "Hrs",
        quantity: 730,
        unit_price: 1,
        monthly_cost: 730,
      },
    ]);
  });

  it("adds declared nodes, falling back to the minimum node count", async () => {
    const three = await price(
      rated(rows),
      resource("aws_eks_cluster", { node_count: 3, instance_type: "t3.large" }),
    );
    expect(three.estimate.monthly_cost).toBe(730 + 3 * 1460);
    expect(three.estimate.breakdown[1]).toEqual({
      description: "3x node (t3.large) compute",
      unit: "nodes",
      quantity: 3,
      unit_price: 1460,
      monthly_cost: 4380,
    });
    expect(three.estimate.notes).toContain("Node cost estimated for 3 nodes of type t3.large");
    const minimum = await price(
      rated(rows),
      resource("aws_eks_cluster", { min_node_count: 2, instance_type: "t3.large" }),
    );
    expect(minimum.estimate.monthly_cost).toBe(730 + 2920);
  });

  it("multiplies the unrounded node cost, so cents do not drift with the node count", async () => {
    const { estimate } = await price(
      rated([
        rate("aws", "kubernetes", "standard", 1),
        rate("aws", "compute", "t3.large", 0.00101),
      ]),
      resource("aws_eks_cluster", { node_count: 1000, instance_type: "t3.large" }),
    );
    // 0.00101 * 730 = 0.7373 a node. Rounded to 0.74 first it would be 1470.00.
    expect(estimate.monthly_cost).toBe(1467.3);
  });

  it("leaves the cluster unpriced when nodes cannot be priced", async () => {
    const untyped = await price(rated(rows), resource("aws_eks_cluster", { node_count: 3 }));
    expect(untyped.estimate).toBeUndefined();
    expect(untyped.missing).toBe(
      "Node count set without a node instance type. Add the node type to price the nodes.",
    );
    const unrated = await price(
      rated(rows),
      resource("aws_eks_cluster", { node_count: 3, instance_type: "m5.large" }),
    );
    expect(unrated.missing).toMatch(/^Supply aws\/us-east-1\/compute\/m5\.large\/ in /);
  });

  it("prices a node group as its declared node count, never as one node", async () => {
    const five = await price(
      rated(rows),
      resource("aws_eks_node_group", {
        instance_type: "t3.large",
        node_count: 5,
        min_node_count: 1,
      }),
    );
    expect(five.estimate.monthly_cost).toBe(5 * 1460);
    expect(five.estimate.breakdown).toEqual([
      {
        description: "5x t3.large compute (730h/month)",
        unit: "Hrs",
        quantity: 3650,
        unit_price: 2,
        monthly_cost: 7300,
      },
    ]);
    expect(five.estimate.notes).toContain("5 nodes priced");
    const minimum = await price(
      rated(rows),
      resource("aws_eks_node_group", {
        instance_type: "t3.large",
        min_node_count: 2,
        max_node_count: 6,
      }),
    );
    expect(minimum.estimate.monthly_cost).toBe(2920);
    expect(minimum.estimate.notes).toEqual(
      expect.arrayContaining([
        "Node count not declared; priced at the autoscaling minimum of 2",
        "Autoscaling above this count is not priced",
      ]),
    );
    const zero = await price(
      rated(rows),
      resource("aws_eks_node_group", { instance_type: "t3.large", node_count: 0 }),
    );
    expect(zero.estimate.monthly_cost).toBe(0);
  });

  it("does not assume a node count, a node type or a fractional node", async () => {
    const none = await price(
      rated(rows),
      resource("aws_eks_node_group", { instance_type: "t3.large" }),
    );
    expect(none.estimate).toBeUndefined();
    expect(none.missing).toBe("Declare the node count. None is assumed.");
    const half = await price(
      rated(rows),
      resource("aws_eks_node_group", { instance_type: "t3.large", node_count: 2.5 }),
    );
    expect(half.missing).toBe("Cannot read the node count. Set a whole number.");
    const untyped = await price(rated(rows), resource("aws_eks_node_group", { node_count: 3 }));
    expect(untyped.missing).toBe("Missing compute instance type. Resolve attributes.");
  });

  it("prices GKE nodes per zone, and only when the zones can be read", async () => {
    const gke = [
      rate("gcp", "kubernetes", "standard", 1),
      rate("gcp", "compute", "e2-standard-2", 2),
    ];
    const pool = (attributes: object) =>
      price(
        rated(gke),
        resource("google_container_node_pool", {
          machine_type: "e2-standard-2",
          node_count: 2,
          ...attributes,
        }),
      );
    const zonal = await pool({ zone: "us-central1-a" });
    expect(zonal.estimate.monthly_cost).toBe(2 * 1460);
    const spread = await pool({
      zone: "us-central1",
      node_locations: ["us-central1-a", "us-central1-b", "us-central1-c"],
    });
    expect(spread.estimate.monthly_cost).toBe(6 * 1460);
    expect(spread.estimate.notes).toContain("6 nodes priced: 2 in each of 3 zones");
    const unreadable =
      "GKE counts nodes per zone and the zones cannot be read here. Use a zonal cluster, or set node_locations on the node pool.";
    for (const attributes of [
      { zone: "us-central1" },
      {},
      { zone: "us-central1-a", node_locations: "${var.zones}" },
      { zone: "us-central1", node_locations: [] },
    ]) {
      const regional = await pool(attributes);
      expect(regional.estimate).toBeUndefined();
      expect(regional.missing).toBe(unreadable);
    }
    // A cluster's own node count is per zone too, and a removed default pool has no nodes.
    const cluster = (attributes: object) =>
      price(
        rated(gke),
        resource("google_container_cluster", {
          machine_type: "e2-standard-2",
          node_count: 1,
          ...attributes,
        }),
      );
    expect((await cluster({ zone: "us-central1-a" })).estimate.monthly_cost).toBe(730 + 1460);
    expect((await cluster({ zone: "us-central1" })).missing).toBe(unreadable);
    // A zonal cluster's node_locations is the zones added to its own.
    const added = await cluster({
      zone: "us-central1-a",
      node_locations: ["us-central1-b", "us-central1-c"],
    });
    expect(added.estimate.monthly_cost).toBe(730 + 3 * 1460);
    const none = await cluster({ zone: "us-central1-a", node_locations: [] });
    expect(none.estimate.monthly_cost).toBe(730 + 1460);
    expect((await cluster({ zone: "us-central1-a", inline_node_pools: true })).missing).toBe(
      "Node pools declared inside a GKE cluster are not priced. Declare each as google_container_node_pool.",
    );
    expect((await cluster({ node_count: undefined })).missing).toBe(
      "Declare the node count. None is assumed.",
    );
    const bare = await price(rated(gke), resource("google_container_cluster", {}));
    expect(bare.estimate.notes).toContain(
      "No nodes are declared on the cluster; only the control plane is priced",
    );
    const removed = await cluster({ zone: "us-central1", remove_default_node_pool: true });
    expect(removed.estimate.monthly_cost).toBe(730);
    expect(removed.estimate.notes).toContain(
      "Default node pool removed; nodes are priced on their node pools",
    );
  });
});

describe("internet egress", () => {
  const rows = parts("aws", { EGRESS_GB: 0.5 });

  it("prices declared egress and assumes 100 GB when undeclared", async () => {
    const declared = await price(
      rated(rows),
      resource("aws_data_transfer", { monthly_egress_gb: 40 }),
    );
    expect(declared.estimate.monthly_cost).toBe(20);
    expect(declared.estimate.confidence).toBe("low");
    expect(declared.estimate.breakdown).toEqual([
      {
        description: "Internet egress (40 GB/month, estimated)",
        unit: "GB",
        quantity: 40,
        unit_price: 0.5,
        monthly_cost: 20,
      },
    ]);
    expect(declared.estimate.notes).toEqual(["Internet egress only. Internal transfers excluded."]);
    const assumed = await price(rated(rows), resource("aws_data_transfer", {}));
    expect(assumed.estimate.monthly_cost).toBe(50);
    expect(assumed.estimate.notes[0]).toBe(
      "Data transfer cost estimated at 100 GB/month egress; actual costs depend on traffic volume and destination",
    );
  });

  it("treats declared zero egress as a real zero and rejects a negative volume", async () => {
    const zero = await price(rated(rows), resource("aws_data_transfer", { monthly_egress_gb: 0 }));
    expect(zero.estimate.monthly_cost).toBe(0);
    expect(zero.breakdown.coverage?.complete).toBe(true);
    const bad = await price(rated(rows), resource("aws_data_transfer", { monthly_egress_gb: -5 }));
    expect(bad.missing).toBe("Invalid monthly_egress_gb. Use a number from zero.");
  });

  it("treats a zero rate as a price and an absent rate as unknown", async () => {
    const free = await price(
      rated(parts("aws", { EGRESS_GB: 0 })),
      resource("aws_data_transfer", { monthly_egress_gb: 500 }),
    );
    expect(free.estimate.monthly_cost).toBe(0);
    expect(free.breakdown.coverage?.complete).toBe(true);
    const unknown = await price(
      rated([rate("aws", "compute", "t3.large", 1)]),
      resource("aws_data_transfer", { monthly_egress_gb: 500 }),
    );
    expect(unknown.estimate).toBeUndefined();
    expect(unknown.missing).toMatch(/^Supply aws\/us-east-1\/component\/EGRESS_GB\/ in /);
  });
});

describe("inputs a parser could not read", () => {
  const rows = [
    rate("aws", "database", "db.t3.micro", 2, "mysql"),
    rate("aws", "storage", "gp3", 7),
  ];
  const reason = (names: string) =>
    "Cannot read " + names + ". Write a literal value or supply its variable.";

  it("leaves the resource unpriced and names the inputs, whatever its type", async () => {
    const database = await price(
      rated(rows),
      resource("aws_db_instance", {
        instance_type: "db.t3.micro",
        engine: "mysql",
        unreadable: ["storage_size_gb", "multi_az"],
      }),
    );
    expect(database.estimate).toBeUndefined();
    expect(database.missing).toBe(reason("storage_size_gb, multi_az"));
    expect(database.breakdown.coverage?.complete).toBe(false);
    const volume = await price(
      rated(rows),
      resource("aws_ebs_volume", { storage_type: "gp3", unreadable: ["storage_size_gb"] }),
    );
    expect(volume.estimate).toBeUndefined();
    expect(volume.missing).toBe(reason("storage_size_gb"));
  });

  it("repeats attribute names only, and ignores an empty list", async () => {
    const odd = await price(
      rated(rows),
      resource("aws_ebs_volume", { storage_type: "gp3", unreadable: ["<b>x</b>", 7] }),
    );
    expect(odd.missing).toBe(reason("a cost input"));
    const none = await price(
      rated(rows),
      resource("aws_ebs_volume", { storage_type: "gp3", storage_size_gb: 10, unreadable: [] }),
    );
    expect(none.estimate.monthly_cost).toBe(70);
  });
});
