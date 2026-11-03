import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from './button';

export function Pagination({
  page,
  pageSize,
  total,
  onPage,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <nav
      aria-label="Pagination"
      className="flex flex-col items-center justify-between gap-3 sm:flex-row"
    >
      <p className="text-sm text-ink-muted" aria-live="polite">
        {total === 0 ? 'No results' : `Showing ${from}–${to} of ${total}`}
      </p>
      <div className="flex items-center gap-2">
        <Button
          variant="secondary"
          onClick={() => onPage(page - 1)}
          disabled={page <= 1}
          icon={<ChevronLeft aria-hidden className="size-4" />}
        >
          Previous
        </Button>
        <span className="px-2 text-sm text-ink-muted">
          Page {Math.min(page, pages)} of {pages}
        </span>
        <Button
          variant="secondary"
          onClick={() => onPage(page + 1)}
          disabled={page >= pages}
          className="flex-row-reverse"
          icon={<ChevronRight aria-hidden className="size-4" />}
        >
          Next
        </Button>
      </div>
    </nav>
  );
}
