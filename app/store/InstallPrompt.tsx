'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { Download, Share, SquarePlus, X } from 'lucide-react';

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

const DISMISSED_KEY = 'fitmeal-store-install-dismissed-v2';

// localStorage が使えない閲覧モードでも落ちないように
function dismissed(): boolean {
  try {
    return !!localStorage.getItem(DISMISSED_KEY);
  } catch {
    return false;
  }
}

/** ホーム画面への追加の案内。Android 等はボタン1つ、iPhone / iPad は手順を表示（Apple が自動追加を許していないため） */
export default function InstallPrompt() {
  const [event, setEvent] = useState<BeforeInstallPromptEvent | null>(null);
  const [mode, setMode] = useState<'hidden' | 'button' | 'ios'>('hidden');
  const pathname = usePathname() || '';
  const hasTabs = !/\/(login|account\/reset)/.test(pathname);

  useEffect(() => {
    if (dismissed()) return;
    const nav = navigator as Navigator & { standalone?: boolean };
    if (nav.standalone || window.matchMedia('(display-mode: standalone)').matches) return;

    const isIos = /iPhone|iPad|iPod/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
    const timer = isIos ? window.setTimeout(() => setMode('ios'), 1200) : undefined;

    const handler = (e: Event) => {
      e.preventDefault();
      setEvent(e as BeforeInstallPromptEvent);
      setMode('button');
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('beforeinstallprompt', handler);
    };
  }, []);

  async function install() {
    if (!event) return;
    await event.prompt();
    await event.userChoice;
    setMode('hidden');
    setEvent(null);
  }

  function dismiss() {
    try {
      localStorage.setItem(DISMISSED_KEY, '1');
    } catch {
      // 保存できなくても閉じる
    }
    setMode('hidden');
  }

  if (mode === 'hidden') return null;

  return (
    <div
      className={`fixed left-3 right-3 z-40 mx-auto flex max-w-md items-center gap-3 rounded-2xl bg-emerald-700 p-3 text-white shadow-2xl md:bottom-3 ${
        hasTabs ? 'bottom-[calc(4.5rem+env(safe-area-inset-bottom))]' : 'bottom-[calc(0.75rem+env(safe-area-inset-bottom))]'
      }`}
    >
      <Download className="h-5 w-5 flex-shrink-0" strokeWidth={2.2} />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-bold">アプリとしてホーム画面に追加</div>
        {mode === 'ios' ? (
          <div className="mt-1 text-xs leading-relaxed">
            共有ボタン
            <Share className="mx-1 inline h-4 w-4 align-[-3px]" strokeWidth={2.2} aria-hidden />
            を押して「ホーム画面に追加」
            <SquarePlus className="mx-1 inline h-4 w-4 align-[-3px]" strokeWidth={2.2} aria-hidden />
            を選んでください
          </div>
        ) : (
          <div className="mt-0.5 text-xs">次からアイコンを押すだけで開けます</div>
        )}
      </div>
      {mode === 'button' && (
        <button
          type="button"
          onClick={install}
          className="flex-shrink-0 rounded-full bg-white px-4 py-2 text-sm font-bold text-emerald-700"
        >
          追加
        </button>
      )}
      <button type="button" onClick={dismiss} className="flex h-9 w-9 flex-shrink-0 items-center justify-center" aria-label="閉じる">
        <X className="h-4 w-4" strokeWidth={2.4} />
      </button>
    </div>
  );
}
