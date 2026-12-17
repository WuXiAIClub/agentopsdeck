/**
 * Model metadata resolution, fallback selection, and TTL cache helpers
 * (MDL-04, MDL-05, MDL-06, MDL-07, MDL-08, MDL-09, MDL-12).
 */

export interface ModelDescriptor {
  id: string;
  provider: string;
  contextWindow?: number;
  deprecated?: boolean;
}

export function selectFallbackModel(models: readonly ModelDescriptor[], preferredId?: string): ModelDescriptor | undefined {
  if (preferredId) {
    const exact = models.find((m) => m.id === preferredId && !m.deprecated);
    if (exact) return exact;
  }
  return models.find((m) => !m.deprecated) ?? models[0];
}
