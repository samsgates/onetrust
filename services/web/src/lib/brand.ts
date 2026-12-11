// The product name lives in one file at the repository root (brand.config.json) so a
// rename touches nothing else. It is bundled at build time.
import brandConfig from '../../../../brand.config.json';

export interface Brand {
  name: string; productName: string; tagline: string; slug: string; workingName: boolean;
  outcomeRefAttribute: string; cliName: string; agentTagKey: string;
}
export const brand: Brand = brandConfig as Brand;
