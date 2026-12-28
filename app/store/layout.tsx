import type { Metadata, Viewport } from 'next';
import InstallPrompt from './InstallPrompt';
import { ToastProvider } from '@/components/Toast';

export const metadata: Metadata = {
  title: 'FitMeal 店舗管理',
  // /store 配下に置くと proxy.ts の認可でログイン画面へ転送され、アプリとして追加できない。
  // そのため public 直下（/store で始まらない名前）に置いている。
  manifest: '/fitmeal-store-app.webmanifest',
  icons: { icon: '/fitmeal-favicon.png', apple: '/fitmeal-store-app-180.png' },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'FitMeal店舗',
  },
};

// viewportFit: cover … ホーム画面アプリで、下のタブを iPhone のバーに重ねないため
export const viewport: Viewport = {
  themeColor: '#059669',
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  viewportFit: 'cover',
};

export default function StoreLayout({ children }: { children: React.ReactNode }) {
  return (
    <ToastProvider>
      {children}
      <InstallPrompt />
    </ToastProvider>
  );
}
