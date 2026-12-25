import { getMarketSnapshot } from "./marketSnapshot";
import { analyzeSetup } from "./setupAnalysis";
import type { Budget } from "./paperBudget";
import {
  runAdaptiveResearchCycle,
  type AdaptiveResearchReport,
  type ResearchDataSource,
} from "./intelligence/adaptiveResearch";

export const researchInterval = 15 * 60_000;
const feeds: ResearchDataSource = { snapshot: getMarketSnapshot, analyze: analyzeSetup };

export async function research(
  budget: Budget,
  active: () => boolean,
  source: ResearchDataSource = feeds
): Promise<AdaptiveResearchReport> {
  const isDefaultSource = source === feeds;
  return runAdaptiveResearchCycle({
    budget,
    active,
    source,
    researchIntervalMs: researchInterval,
    enforceMarketHours: isDefaultSource ? process.env.RESPECT_MARKET_HOURS === "true" : false,
    skipDuplicateSuppression: !isDefaultSource,
  });
}
