import { getListCohoPropertiesQueryKey } from '@workspace/api-client-react';

// One shared request for every COHO property (the server reads all COHO pages and keeps them
// 15 minutes), so the top bar, Calendar, Maintenance and the new-action form share one cache entry.
export const allCohoPropertiesParams = { page: 1, pageSize: 500 };
export const allCohoPropertiesQueryKey = getListCohoPropertiesQueryKey(allCohoPropertiesParams);
