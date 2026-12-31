import { getHoldingFacetSnapshot } from './libraryDb'

export async function getHoldingFacetOptions() {
  return getHoldingFacetSnapshot()
}
