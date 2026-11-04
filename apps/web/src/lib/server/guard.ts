import 'server-only';
import { PermissionSet } from '@/lib/navigation';
import { effectiveAccess } from './session';

/**
 * The signed-in user's permissions, for deciding whether to render a page or its "no access"
 * state. Navigation convenience only: the API authorises every request the page makes.
 */
export async function currentPermissions(): Promise<PermissionSet> {
  return new PermissionSet(await effectiveAccess());
}
