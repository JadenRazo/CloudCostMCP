import type { ParsedResource } from "../../types/resources.js";
import { sanitizeForMessage } from "../../util/sanitize.js";
import {
  countOf,
  lambdaArchitecture,
  num as asNumber,
  coerceToString,
  reader,
  noteUnreadable,
  type Reader,
} from "../extractors/helpers.js";
import type { CfnResource } from "./cfn-types.js";

/** Map from CloudFormation resource type to internal Terraform-style type. */
const CFN_TYPE_MAP: Record<string, string> = {
  "AWS::EC2::Instance": "aws_instance",
  "AWS::RDS::DBInstance": "aws_db_instance",
  "AWS::S3::Bucket": "aws_s3_bucket",
  "AWS::EBS::Volume": "aws_ebs_volume",
  "AWS::ElasticLoadBalancingV2::LoadBalancer": "aws_lb",
  "AWS::EC2::NatGateway": "aws_nat_gateway",
  "AWS::EKS::Cluster": "aws_eks_cluster",
  "AWS::Lambda::Function": "aws_lambda_function",
  "AWS::DynamoDB::Table": "aws_dynamodb_table",
  "AWS::SQS::Queue": "aws_sqs_queue",
  "AWS::Route53::HostedZone": "aws_route53_zone",
  "AWS::SecretsManager::Secret": "aws_secretsmanager_secret",
  "AWS::ECR::Repository": "aws_ecr_repository",
  "AWS::ElastiCache::CacheCluster": "aws_elasticache_cluster",
  "AWS::CloudFront::Distribution": "aws_cloudfront_distribution",
};

/**
 * Map a single CloudFormation resource to the internal ParsedResource format.
 * Returns null for unsupported resource types (and pushes a warning).
 */
export function mapCfnResource(
  logicalId: string,
  resource: CfnResource,
  region: string,
  filePath: string,
  warnings: string[],
): ParsedResource | null {
  const internalType = CFN_TYPE_MAP[resource.Type];
  if (!internalType) {
    warnings.push(
      `Unsupported CloudFormation resource type: ${sanitizeForMessage(resource.Type, 128)} (${sanitizeForMessage(logicalId, 128)})`,
    );
    return null;
  }

  if (resource.Condition !== undefined)
    warnings.push(
      `CloudFormation resource "${sanitizeForMessage(logicalId, 128)}" has a condition, which is not evaluated. It is counted.`,
    );

  const props = resource.Properties ?? {};
  const inputs = reader();
  const attributes = extractAttributes(resource.Type, props, inputs);
  noteUnreadable(attributes, inputs.unreadable, logicalId, warnings);

  return {
    id: logicalId,
    type: internalType,
    name: logicalId,
    provider: "aws",
    region,
    attributes,
    tags: extractTags(props),
    source_file: filePath,
  };
}

function extractAttributes(
  cfnType: string,
  props: Record<string, unknown>,
  inputs: Reader,
): Record<string, unknown> {
  switch (cfnType) {
    case "AWS::EC2::Instance":
      return {
        instance_type: inputs.text("instance_type", props.InstanceType),
        tenancy: inputs.text("tenancy", props.Tenancy),
        ami: asString(props.ImageId),
      };

    case "AWS::RDS::DBInstance":
      return {
        instance_type: inputs.text("instance_type", props.DBInstanceClass),
        engine: inputs.text("engine", props.Engine),
        storage_type: inputs.text("storage_type", props.StorageType),
        storage_size_gb: inputs.number("storage_size_gb", props.AllocatedStorage),
        multi_az: inputs.flag("multi_az", props.MultiAZ),
      };

    case "AWS::S3::Bucket":
      return {};

    case "AWS::EBS::Volume":
      return {
        storage_type: inputs.text("storage_type", props.VolumeType),
        storage_size_gb: inputs.number("storage_size_gb", props.Size),
        iops: asNumber(props.Iops),
      };

    case "AWS::ElasticLoadBalancingV2::LoadBalancer":
      return {
        load_balancer_type: inputs.text("load_balancer_type", props.Type) ?? "application",
      };

    case "AWS::EC2::NatGateway":
      return {};

    case "AWS::EKS::Cluster":
      return {};

    case "AWS::Lambda::Function":
      return {
        memory_size: inputs.number("memory_size", props.MemorySize),
        timeout: inputs.number("timeout", props.Timeout),
        ...lambdaArchitecture(props.Architectures),
      };

    case "AWS::DynamoDB::Table":
      return {
        billing_mode: inputs.text("billing_mode", props.BillingMode) ?? "PROVISIONED",
        read_capacity: inputs.number(
          "read_capacity",
          (props.ProvisionedThroughput as Record<string, unknown> | undefined)?.ReadCapacityUnits,
        ),
        write_capacity: inputs.number(
          "write_capacity",
          (props.ProvisionedThroughput as Record<string, unknown> | undefined)?.WriteCapacityUnits,
        ),
        table_class: inputs.text("table_class", props.TableClass),
        global_secondary_index_count: countOf(props.GlobalSecondaryIndexes),
      };

    case "AWS::SQS::Queue":
      return { fifo_queue: inputs.flag("fifo_queue", props.FifoQueue) };

    case "AWS::Route53::HostedZone":
      return {};

    case "AWS::SecretsManager::Secret":
      return {};

    case "AWS::ECR::Repository":
      return {};

    case "AWS::ElastiCache::CacheCluster":
      return {
        instance_type: inputs.text("instance_type", props.CacheNodeType),
        node_count: inputs.number("node_count", props.NumCacheNodes),
        engine: inputs.text("engine", props.Engine),
      };

    case "AWS::CloudFront::Distribution":
      return {};

    default:
      return {};
  }
}

function extractTags(props: Record<string, unknown>): Record<string, string> {
  const tags: Record<string, string> = {};
  const rawTags = props.Tags;
  if (Array.isArray(rawTags)) {
    for (const tag of rawTags) {
      if (tag && typeof tag === "object" && "Key" in tag && "Value" in tag) {
        const { Key, Value } = tag as { Key: unknown; Value: unknown };
        tags[coerceToString(Key)] = coerceToString(Value);
      }
    }
  }
  return tags;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
