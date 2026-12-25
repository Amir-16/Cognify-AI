import Link from 'next/link';
import { AuthForm } from '../../components/auth-form';

export default function SignupPage() {
  return (
    <main className="container narrow">
      <AuthForm mode="signup" />
      <p className="muted">
        Already registered? <Link href="/login">Sign in</Link>
      </p>
    </main>
  );
}
