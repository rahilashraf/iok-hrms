import { Spinner } from '@/components/ui/feedback';

export default function Loading() {
  return (
    <div className="flex justify-center py-16">
      <Spinner />
    </div>
  );
}
