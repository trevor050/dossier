export type CollectInvalidDetail = 'body_shape' | 'body_ids' | 'events_limit';

const collectorDetails = [
  'envelope', 'site', 'host', 'host_not_allowed', 'ids', 'previous_vid', 'enrichment',
  'body_json', 'body_shape', 'body_ids', 'events_limit', 'body_size', 'envelope_size',
] as const;

export type RelayCollectorDetail = typeof collectorDetails[number];
export type RelayInvalidDetail = RelayCollectorDetail | CollectInvalidDetail |
  'url' | 'server_key' | 'paths' | 'timeout_ms' | 'ip' | 'now' | 'internal' | 'asn_table' |
  'headers' | 'content_type' | 'input';

export function isRelayCollectorDetail(value: unknown): value is RelayCollectorDetail {
  return collectorDetails.some((detail) => value === detail);
}
