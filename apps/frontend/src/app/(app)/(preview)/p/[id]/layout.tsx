import { ReactNode } from 'react';
import { PreviewWrapper } from '@gitroom/frontend/components/preview/preview.wrapper';
import { cookies } from 'next/headers';
import styles from './preview.module.scss';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const theme = (await cookies()).get('mode')?.value === 'dark' ? 'dark' : 'light';
  return (
    <div className={styles.preview} data-toybaco-shared-preview="" data-theme={theme}>
      <PreviewWrapper>{children}</PreviewWrapper>
      <footer className="flex justify-center px-6 pb-8 text-sm">
        <a
          href="/api/toybaco/about"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-[44px] items-center text-gray-500 underline underline-offset-4"
        >
          ライセンス情報
        </a>
      </footer>
    </div>
  );
}
