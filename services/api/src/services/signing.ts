import { config } from '../config.js';
import { Signer } from '../lib/crypto.js';

let s: Signer | undefined;
/** Ed25519 signer for bundles and evidence packs. Ephemeral keys are only allowed outside production. */
export function signer(): Signer {
  if (!s) {
    const cfg = config();
    s = new Signer(cfg.SIGNING_PRIVATE_KEY_PEM, cfg.SIGNING_KEY_ID, cfg.NODE_ENV !== 'production');
  }
  return s;
}
