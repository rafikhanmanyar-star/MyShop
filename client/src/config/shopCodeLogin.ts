import { isPosDesktopClient } from '../utils/isPosDesktopClient';

// Opt in for the hosted web client only. The API still authorizes the tenant.
export const shopCodeLogin =
  import.meta.env.VITE_SHOP_CODE_LOGIN === 'true' && !isPosDesktopClient();
