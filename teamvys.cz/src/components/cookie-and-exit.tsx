'use client';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import Image from 'next/image';
import { useEffect, useRef, useState } from 'react';

const CONSENT_KEY = 'vys-cookie-consent';

// Rozmazání skla jde inline, ne třídou: autoprefixer z CSS vyhodí `-webkit-backdrop-filter`
// (výchozí cíle jsou Safari 18.5+), a starší iPhony (iOS 15–17) by pak sklo nerozmazaly.
// `brightness` ztlumí světlý obsah pod lištou, takže bílý text drží kontrast i nad mapou.
const GLASS_BACKDROP = 'blur(28px) saturate(1.7) brightness(0.85)';

export function CookieConsent() {
  const [visible, setVisible] = useState(false);
  const reduceMotion = useReducedMotion();

  useEffect(() => {
    try {
      if (!window.localStorage.getItem(CONSENT_KEY)) setVisible(true);
    } catch {
      // storage blocked — keep banner hidden rather than nag on every load
    }
  }, []);

  function choose(value: 'all' | 'necessary') {
    try {
      window.localStorage.setItem(CONSENT_KEY, value);
    } catch {
      // ignore
    }
    // Analytika (Pixel/GA4) čeká na souhlas — dá se jí vědět bez reloadu.
    window.dispatchEvent(new Event('vys-consent-changed'));
    setVisible(false);
  }

  // Tmavé sklo: lišta jezdí přes tmavé i světlé sekce, bílý text musí být čitelný na obou.
  // Odlesk (šikmý přechod + světlá horní hrana) dělá sklo poznatelné i nad jednolitě tmavým úvodem.
  // Průhlednost se animuje na samotném skle — u předka by rozmazání přestalo fungovat.
  return (
    <AnimatePresence>
      {visible ? (
        <div key="cookie-consent" className="pointer-events-none fixed inset-x-0 bottom-0 z-[120] p-3 md:p-5">
          <motion.div
            data-cookie-consent=""
            initial={{ opacity: 0, y: reduceMotion ? 0 : 24 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: reduceMotion ? 0 : 24 }}
            transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
            style={{ backdropFilter: GLASS_BACKDROP, WebkitBackdropFilter: GLASS_BACKDROP }}
            className="pointer-events-auto mx-auto flex max-w-3xl flex-col gap-3 rounded-2xl border border-white/[0.17] bg-[#15151D]/60 bg-[linear-gradient(135deg,rgba(255,255,255,0.085),rgba(255,255,255,0.02)_42%,rgba(255,255,255,0.05))] p-4 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.22),inset_0_-1px_0_rgba(255,255,255,0.05),0_20px_60px_rgba(0,0,0,0.45)] md:flex-row md:items-center md:gap-5 md:p-5"
          >
            <p className="flex-1 text-sm leading-relaxed text-white/90">
              <span className="font-bold text-white">🍪 Cookies.</span> Používáme nezbytné cookies pro chod webu a přihlášení. Volitelné
              cookies nám pomáhají web zlepšovat.
            </p>
            <div className="flex shrink-0 gap-2">
              <button
                type="button"
                onClick={() => choose('necessary')}
                className="rounded-full border border-white/20 bg-white/[0.08] px-4 py-2 text-sm font-semibold text-white/90 transition hover:bg-white/[0.16]"
              >
                Jen nezbytné
              </button>
              <button
                type="button"
                onClick={() => choose('all')}
                className="rounded-full bg-white px-5 py-2 text-sm font-bold text-[#0B0B10] transition hover:bg-white/90"
              >
                Přijmout vše
              </button>
            </div>
          </motion.div>
        </div>
      ) : null}
    </AnimatePresence>
  );
}

export function ExitGuard() {
  const [open, setOpen] = useState(false);
  const shownRef = useRef(false);

  // Mouse leaving through the top of the viewport means the visitor is heading
  // for the back arrow / tab bar. Asking once per page load is enough.
  useEffect(() => {
    if (window.matchMedia('(pointer: coarse)').matches) return;

    const onMouseOut = (event: MouseEvent) => {
      if (event.relatedTarget || event.clientY > 4 || shownRef.current) return;
      shownRef.current = true;
      setOpen(true);
    };
    document.addEventListener('mouseout', onMouseOut);
    return () => document.removeEventListener('mouseout', onMouseOut);
  }, []);

  function stay() {
    setOpen(false);
  }

  function leave() {
    setOpen(false);
    window.history.back();
  }

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[130] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="w-full max-w-sm rounded-3xl border border-white/10 bg-[#15151D] p-6 text-center text-white shadow-[0_30px_90px_rgba(0,0,0,0.6)]">
        <Image
          src="/cats/premyslim.png"
          alt="Maskot VYS přemýšlí"
          width={160}
          height={160}
          className="mx-auto h-40 w-40 object-contain"
        />
        <h2 className="mt-3 text-xl font-black">Opravdu chceš odejít?</h2>
        <p className="mt-2 text-sm leading-relaxed text-white/70">
          Ještě jsme ti toho tolik neukázali… kroužky, tábory i appku s XP.
        </p>
        <div className="mt-5 flex flex-col gap-2">
          <button
            type="button"
            onClick={stay}
            className="rounded-full bg-white px-5 py-2.5 text-sm font-bold text-[#0B0B10] transition hover:bg-white/90"
          >
            Zůstávám 🐾
          </button>
          <button
            type="button"
            onClick={leave}
            className="rounded-full border border-white/20 px-5 py-2.5 text-sm font-semibold text-white/60 transition hover:bg-white/10"
          >
            Odejít
          </button>
        </div>
      </div>
    </div>
  );
}
