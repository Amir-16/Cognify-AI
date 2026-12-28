import { redirect } from 'next/navigation';

/** Phase 4 replaced the one-shot Ask page with Chat. Old links keep working. */
export default function AskPage(): never {
  redirect('/chat');
}
