import { redirect } from 'next/navigation';

/** `/scheduling` opens the calendar (Batch 3.6). */
export default function Page() {
  redirect('/scheduling/calendar');
}
