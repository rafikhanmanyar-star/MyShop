import { isCloud } from './edition';

// Hosted sessions never use an organization picker, even with a desktop bridge.
export const shopCodeLogin = isCloud();
