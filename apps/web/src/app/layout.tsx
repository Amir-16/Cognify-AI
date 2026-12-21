import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { SessionProvider } from '../components/session-provider';
import './globals.css';

export const metadata: Metadata = {
  title: 'Cognify AI',
  description: 'Ask questions about your organization’s documents and get cited answers.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <SessionProvider>{children}</SessionProvider>
      </body>
    </html>
  );
}
