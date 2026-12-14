'use client';

import { animate, motion, useReducedMotion } from 'framer-motion';
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

/**
 * Posuvný pás karet. Posuvný prvek všechno mimo sebe uřízne rovnou čarou, proto
 * má nahoře i dole místo pro stín a do stran jde až k okraji světlého panelu
 * (záporné okraje ruší jeho odsazení p-4 / md:p-6 / lg:p-8). Rozložení stránky se
 * tím nemění: co přidá pt/pb, zase ubere -mt/-mb.
 *
 * `touch-pan-x` sem nevracet — prstem položeným na kartě by pak nešla posouvat
 * stránka nahoru a dolů.
 */
const ROW_FRAME = 'relative -mx-4 -mb-16 -mt-6 md:-mx-6 lg:-mx-8';
const ROW_SCROLL =
  'flex snap-x snap-mandatory gap-4 overflow-x-auto overscroll-x-contain scroll-smooth px-4 pb-20 pt-12 sm:gap-5 md:px-6 lg:px-8 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden';

export function CardRow({ align, children }: { align: 'stretch' | 'start'; children: ReactNode }) {
  return (
    <div className={ROW_FRAME}>
      <div data-card-row className={`${ROW_SCROLL} ${align === 'stretch' ? 'items-stretch' : 'items-start'}`}>
        {children}
      </div>
      {/* Na počítači se karty do kraje panelu rozplynou; na telefonu je kraj displeje hrana sama o sobě.
          Užší než odsazení panelu, ať nesahá na zvednutou krajní kartu, a dolů ne až na konec
          pásu — přelezlo by to zaoblený roh panelu. */}
      <div aria-hidden className="pointer-events-none absolute bottom-10 left-0 top-4 z-20 hidden w-4 bg-gradient-to-r from-brand-paper to-transparent md:block lg:w-6" />
      <div aria-hidden className="pointer-events-none absolute bottom-10 right-0 top-4 z-20 hidden w-4 bg-gradient-to-l from-brand-paper to-transparent md:block lg:w-6" />
    </div>
  );
}

/* ---------- klik na město v mapě → jeho karta ---------- */

/** Dojezd stránky ke kartám (s). */
const GLIDE = 0.56;
/** Jak dlouho zůstane karta zvednutá, než se zase vrátí mezi ostatní (ms). */
const HOLD = 2000;
/** Odchod karet, když se přeskakuje daleko (ms). */
const LEAVE = 100;
/** Karty nejdřív přijedou, vybraná vystoupí až potom: ke konci dojezdu stránky, nebo hned, když se stránka nehýbe (ms). */
const RISE_AFTER_GLIDE = 380;
const RISE = 140;
/** Spodní hrana pevné lišty webu a nejmenší mezera kolem karty (px). */
const NAV_BOTTOM = 84;
const GAP = 28;

const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

export type CityFocus = { city: string; /** Karta už je na místě a smí se zvednout. */ landed: boolean } | null;

/** Kam dojet stránkou, aby byla karta celá vidět. `null` = vidět už je, stránkou se nehýbe. */
function pageTarget(item: HTMLElement) {
  const { top, bottom, height } = item.getBoundingClientRect();
  if (top >= NAV_BOTTOM + GAP && bottom <= window.innerHeight - GAP) return null;
  const free = window.innerHeight - NAV_BOTTOM - height;
  // Karta sedne kousek pod střed, ať nad ní zůstane kus mapy, ze které se klikalo.
  const wanted = NAV_BOTTOM + Math.max(12, free * 0.6);
  const end = document.documentElement.scrollHeight - window.innerHeight;
  const target = Math.min(end, Math.max(0, window.scrollY + top - wanted));
  return Math.abs(target - window.scrollY) < 2 ? null : target;
}

/** Posun pásu, při kterém je karta uprostřed (u krajních karet co nejblíž středu). */
function rowTarget(row: HTMLElement, item: HTMLElement) {
  const a = row.getBoundingClientRect();
  const b = item.getBoundingClientRect();
  const centred = row.scrollLeft + (b.left + b.width / 2) - (a.left + a.width / 2);
  return Math.min(row.scrollWidth - row.clientWidth, Math.max(0, centred));
}

function jumpRow(row: HTMLElement, left: number) {
  row.style.scrollBehavior = 'auto';
  row.scrollLeft = left;
  row.style.scrollBehavior = '';
}

/** Fotky karty a jejích sousedů se jinak začnou stahovat, až když přijedou. */
function loadPhotos(items: HTMLElement[], index: number) {
  items.slice(Math.max(0, index - 1), index + 2).forEach((item) => {
    item.querySelectorAll('img').forEach((photo) => { photo.loading = 'eager'; });
  });
}

function cityCards(area: HTMLElement | null, city: string) {
  const row = area?.querySelector<HTMLElement>('[data-card-row]') ?? null;
  const items = Array.from(row?.querySelectorAll<HTMLElement>('[data-city]') ?? []);
  return { row, items, index: items.findIndex((item) => item.dataset.city === city) };
}

/**
 * Po kliknutí na město dojede stránka ke kartám a karta města se zvedne před
 * ostatní. Blízká karta prostě přijede. Ke vzdálené se pás neprotáčí přes celou
 * nabídku (míhaly se prázdné fotky): karty odejdou, pás se mezitím přesune a
 * vybraná přijede z té strany, kde v pásu leží.
 *
 * `areaRef` je prvek, ve kterém leží mapa i pás karet (`CardRow`). Každá karta
 * v pásu potřebuje obal s `data-city` a uvnitř něj obal `data-slide` — ten se
 * posouvá tady, zvednutí dělá `LiftCard`.
 */
export function useCityPick(areaRef: RefObject<HTMLElement | null>) {
  const [focus, setFocus] = useState<CityFocus>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const lastRef = useRef({ city: '', at: 0 });
  /** Kde člověk naposledy stiskl — podle toho se pozná, jestli se myš od kliknutí pohnula. */
  const pressRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const area = areaRef.current;
    const press = (event: PointerEvent) => { pressRef.current = { x: event.clientX, y: event.clientY }; };
    area?.addEventListener('pointerdown', press, { capture: true, passive: true });
    return () => {
      area?.removeEventListener('pointerdown', press, { capture: true });
      stopRef.current?.();
    };
  }, [areaRef]);

  /** Myš nad městem — než klikne, fotka už se stahuje. */
  const warm = useCallback((city: string) => {
    const { items, index } = cityCards(areaRef.current, city);
    if (index >= 0) loadPhotos(items, index);
  }, [areaRef]);

  const pick = useCallback((city: string) => {
    const area = areaRef.current;
    const { row, items, index } = cityCards(area, city);
    if (!area || !row || index < 0) return;
    // Druhý klik dvojkliku nesmí rozjetý dojezd spustit od začátku.
    const last = lastRef.current;
    lastRef.current = { city, at: performance.now() };
    if (last.city === city && lastRef.current.at - last.at < GLIDE * 1000) return;
    stopRef.current?.();
    const item = items[index];
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const cleanups: (() => void)[] = [];
    stopRef.current = () => cleanups.forEach((clean) => clean());
    const after = (ms: number, run: () => void) => {
      const timer = window.setTimeout(run, ms);
      cleanups.push(() => window.clearTimeout(timer));
    };
    const listen = (target: Window | HTMLElement, type: string, run: (event: Event) => void) => {
      target.addEventListener(type, run, { passive: true });
      cleanups.push(() => target.removeEventListener(type, run));
    };

    setFocus({ city, landed: false });
    loadPhotos(items, index);

    /* stránka */
    const top = pageTarget(item);
    if (top !== null && calm) window.scrollTo(0, top);
    if (top !== null && !calm) {
      const started = performance.now();
      const glide = animate(window.scrollY, top, { duration: GLIDE, ease: [0.77, 0, 0.175, 1], onUpdate: (y) => window.scrollTo(0, y) });
      cleanups.push(() => glide.stop());
      // Kdo sáhne na stránku, má přednost. Kolečko hned po kliknutí je jen doběh předchozího posunu.
      listen(window, 'wheel', () => { if (performance.now() - started > 150) glide.stop(); });
      listen(window, 'touchstart', () => glide.stop());
      listen(window, 'keydown', () => glide.stop());
    }

    /* pás karet */
    const slides = items.map((element) => element.querySelector<HTMLElement>('[data-slide]') ?? element);
    const target = rowTarget(row, item);
    const travel = target - row.scrollLeft;
    const side = Math.sign(travel);
    const near = Math.abs(travel) <= item.offsetWidth * 1.3;

    const land = () => {
      setFocus({ city, landed: true });
      // Posune-li pás člověk sám, vybírá dál — ostatní karty se hned vrátí.
      listen(row, 'scroll', () => { if (Math.abs(row.scrollLeft - target) > 24) setFocus(null); });
      after(HOLD, () => setFocus(null));
    };

    // Špendlíky i karty projedou pod stojící myší. Aby se samy neotevíraly, nereagují na
    // najetí (`data-quiet`), dokud se myš po dojezdu nepohne z místa, kde se kliklo.
    // Kliknout na ně ale jde pořád: kdo se kolečkem vrátí k mapě, kliká bez pohybu myši.
    // (Samotný `pointermove` nestačí: po dojezdu ho prohlížeč pošle i stojící myši.)
    area.dataset.quiet = '';
    const press = pressRef.current;
    after(GLIDE * 1000, () => listen(window, 'pointermove', (event) => {
      const { clientX: x, clientY: y } = event as PointerEvent;
      if (!press || Math.hypot(x - press.x, y - press.y) > 4) delete area.dataset.quiet;
    }));

    if (near || calm) {
      // Pás skočí na místo a karty se na oko vrátí tam, kde byly — zbytek dojedou samy.
      jumpRow(row, target);
      slides.forEach((slide) => {
        const now = getComputedStyle(slide);
        const x = now.transform === 'none' ? 0 : new DOMMatrixReadOnly(now.transform).m41;
        const opacity = now.opacity;
        slide.getAnimations().forEach((animation) => animation.cancel());
        if (calm) {
          if (travel) slide.animate({ opacity: [0, 1] }, { duration: 200 });
        } else if (Math.abs(x + travel) > 1 || opacity !== '1') {
          slide.animate({ transform: [`translateX(${x + travel}px)`, 'translateX(0px)'], opacity: [opacity, '1'] }, { duration: 520, easing: EASE_OUT });
        }
      });
      after(calm ? 0 : top !== null ? RISE_AFTER_GLIDE : RISE / 2, land);
      return;
    }

    slides.forEach((slide) => {
      const { opacity, transform } = getComputedStyle(slide);
      slide.getAnimations().forEach((animation) => animation.cancel());
      slide.animate([{ opacity, transform }, { opacity: 0, transform: `translateX(${-side * 28}px)` }], { duration: LEAVE, easing: EASE_OUT, fill: 'forwards' });
    });
    after(LEAVE, () => {
      jumpRow(row, target);
      slides.forEach((slide, position) => {
        slide.getAnimations().forEach((animation) => animation.cancel());
        const distance = Math.abs(position - index);
        if (distance > 4) return;
        const delay = distance * 40;
        slide.animate({ opacity: [0, 1] }, { duration: 240, delay, easing: 'linear', fill: 'backwards' });
        slide.animate({ transform: [`translateX(${side * item.offsetWidth * 0.45}px)`, 'translateX(0px)'] }, { duration: 560, delay, easing: EASE_OUT, fill: 'backwards' });
      });
    });
    after(top !== null ? RISE_AFTER_GLIDE : LEAVE + RISE, land);
  }, [areaRef]);

  return { focus, pick, warm };
}

/* ---------- zvednutí karty ---------- */

export type LiftState = 'rest' | 'picked' | 'aside';

const LIFT: Record<LiftState, string> = {
  rest: 'translateY(0px) scale(1)',
  picked: 'translateY(-6px) scale(1.03)',
  aside: 'translateY(0px) scale(0.97)',
};

/**
 * Vybraná karta se zvedne nad ostatní a ty na chvíli ustoupí dozadu. Stín leží ve
 * vlastní vrstvě pod kartou a mění se jen jeho průhlednost, takže se při pohybu
 * nepřekresluje. Padá hlavně dolů: ve městě se dvěma kartami se zvednou obě a do
 * stran by si stínily navzájem (šedý pruh v mezeře).
 */
export function LiftCard({ state, children }: { state: LiftState; children: ReactNode }) {
  const calm = useReducedMotion();
  const spring = state === 'picked' ? { type: 'spring', duration: 0.55, bounce: 0.3 } as const : { type: 'spring', duration: 0.5, bounce: 0 } as const;
  return (
    <motion.div
      initial={false}
      animate={{ transform: calm ? LIFT.rest : LIFT[state], opacity: state === 'aside' ? 0.58 : 1 }}
      transition={{ ...spring, opacity: { duration: 0.3, ease: [0.22, 1, 0.36, 1] } }}
      className="relative h-full"
    >
      <motion.span
        aria-hidden
        initial={false}
        animate={{ opacity: state === 'picked' ? 1 : 0 }}
        transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
        className="pointer-events-none absolute inset-0 rounded-[30px] shadow-[0_40px_56px_-36px_rgba(46,16,88,0.5),0_14px_26px_-18px_rgba(46,16,88,0.22)]"
      />
      <div className="relative h-full">{children}</div>
    </motion.div>
  );
}
