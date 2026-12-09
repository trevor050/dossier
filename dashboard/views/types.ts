import type * as Explore from '../../src/server/analytics/explore.js';
import type * as Report from '../../src/server/analytics/report.js';

/** Response shapes of the analytics API (type-only imports of the server functions). */
export type BriefData = Awaited<ReturnType<typeof Explore.brief>>;
export type VisitsData = Awaited<ReturnType<typeof Explore.visits>>;
export type SegmentsData = Awaited<ReturnType<typeof Explore.segments>>;
export type FlowsData = Awaited<ReturnType<typeof Explore.flows>>;
export type AttentionData = Awaited<ReturnType<typeof Explore.attention>>;
export type ActionsData = Awaited<ReturnType<typeof Explore.actions>>;
export type OverviewData = Awaited<ReturnType<typeof Report.overview>>;
export type AcquisitionData = Awaited<ReturnType<typeof Report.acquisition>>;
export type PageData = Awaited<ReturnType<typeof Report.page>>;
export type BehaviorData = Awaited<ReturnType<typeof Report.behavior>>;
export type FunnelsData = Awaited<ReturnType<typeof Report.funnels>>;
export type AudienceData = Awaited<ReturnType<typeof Report.audience>>;
export type QualityData = Awaited<ReturnType<typeof Report.quality>>;
export type LiveData = Awaited<ReturnType<typeof Report.live>>;
