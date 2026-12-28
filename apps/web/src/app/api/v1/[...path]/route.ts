import { forward } from '@/lib/server/forward';
import { apiInternalUrl, webClientIpHeader, webTrustedProxyHops } from '@/lib/server/config';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Context = { params: Promise<{ path: string[] }> };

async function handle(request: Request, context: Context): Promise<Response> {
  const { path } = await context.params;
  return forward(request, path, apiInternalUrl(), fetch, {
    trustedProxyHops: webTrustedProxyHops(),
    clientIpHeader: webClientIpHeader(),
  });
}

export const GET = handle;
export const HEAD = handle;
export const POST = handle;
export const PATCH = handle;
export const PUT = handle;
export const DELETE = handle;
