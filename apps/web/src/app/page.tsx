import Link from 'next/link';
import { getServerEnv } from '../lib/server-env';
import { getSystemStatus } from '../lib/system-status';

// Status must be fresh on every request, never cached at build time.
export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const status = await getSystemStatus(getServerEnv().API_INTERNAL_URL);

  return (
    <main className="container">
      <h1>Cognify AI</h1>
      <p className="lead">
        Ask questions about your organization’s documents and get answers with citations.
      </p>
      <p>
        <Link href="/login">Sign in</Link> · <Link href="/signup">Create an account</Link>
      </p>

      <section aria-labelledby="status-heading" className="card">
        <h2 id="status-heading">System status</h2>
        {status.reachable ? (
          <>
            <p>{status.healthy ? 'All systems operational.' : 'Some dependencies are down.'}</p>
            <ul className="checks">
              {status.checks.map((check) => (
                <li key={check.name}>
                  <span className={check.up ? 'dot up' : 'dot down'} aria-hidden="true" />
                  {check.name}: {check.up ? 'up' : 'down'}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p>The API is unreachable.</p>
        )}
      </section>
    </main>
  );
}
