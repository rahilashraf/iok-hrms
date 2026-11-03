import Link from 'next/link';
import { BrandMark } from '@/components/brand';

export default function NotFound() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 text-center">
      <BrandMark />
      <div>
        <h1 className="text-xl font-semibold text-ink">Page not found</h1>
        <p className="mt-1 text-sm text-ink-muted">
          This page does not exist or is not available yet.
        </p>
      </div>
      <Link href="/" className="text-sm font-medium text-brand-600 hover:underline">
        Go to the dashboard
      </Link>
    </main>
  );
}
