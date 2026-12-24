'use client';

import { AnimatePresence, motion, useReducedMotion, useScroll, useTransform } from 'framer-motion';
import { ArrowDown, ArrowRight, ChevronDown } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useId, useMemo, useRef, useState } from 'react';

import { CampPlaces, CampPlaceSkeleton, campOfferTitle, groupCampsByPlace } from '@/components/camp-turnus';
import { HeroTitle } from '@/components/page-hero';
import { SubpageCta } from '@/components/subpage-cta';
import { useAdminCreatedProducts } from '@/lib/admin-created-products';
import { campSchedule } from '@shared/content';

/**
 * Sekce stránky Tábory. Když není vypsaný žádný turnus, místo karet se ukáže
 * „připravujeme" — zbytek stránky vysvětluje, jak tábor funguje, takže má smysl
 * i mimo sezónu.
 *
 * Z táborů je na stránce jen video v úvodu. Fotky z táborů sem nepatří a nabídku
 * vede město (David 24. 12. 2026) — viz `camp-turnus.tsx`.
 */

const EASE = [0.22, 1, 0.36, 1] as const;

function useHasCamps() {
  const { products, loading } = useAdminCreatedProducts();
  return { hasCamps: products.some((product) => product.type === 'Tabor'), loading };
}

/* ---------- úvod: nadpis vlevo, stěna z videa vpravo; jeden ztmavený pruh zasahuje pod nadpis ---------- */

const FILM = '/tabory/tabor-uvod.mp4';
const FILM_POSTER = '/tabory/tabor-uvod.jpg';

// Pruhy videa vedle sebe: telefon 1, tablet 3 (pás nad nadpisem), počítač 2 světlé vpravo od nadpisu
// (velmi široký monitor 3) a před nimi jeden ztmavený, který zasahuje pod pravou část nadpisu.
// Ztmavený je v seznamu poslední, ať úvodní snímek dostane první světlý pruh; na počítači se řadí dopředu.
const STRIPS = [
  { id: 'a', show: '', dim: false },
  { id: 'b', show: 'hidden sm:block', dim: false },
  { id: 'c', show: 'hidden sm:block lg:hidden min-[2200px]:block', dim: false },
  { id: 'pod-nadpisem', show: 'hidden lg:order-first lg:block', dim: true },
] as const;

/**
 * David 24. 12. 2026: „ten text se mi pořád špatně čte přes to video", a když nadpis stál celý mimo video:
 * „ty videa klidně můžou být za textem jako částečně, ale ztmavené musí být". Proto na počítači zasahuje
 * pod pravou část nadpisu jeden pruh videa ztmavený tak, že z něj zbývá nejvýš pětina jasu (vlevo se
 * ztrácí do tmy úplně). Světlé pruhy vpravo jsou bez ztmavení a žádný text přes ně neleží.
 * Slabší ztmavení pod textem nedávat — bílý nadpis pak nejde přečíst. Na telefonu a tabletu je video nad nadpisem.
 *
 * Video je sestřih z původního záběru 1080 × 1920 (14 s, 25 snímků/s), jen záběry přímo z tábora. Dřívější verze byla zmenšená
 * na 720 × 1280 a třikrát překódovaná, proto vypadala nekvalitně. Ani tohle neroztahovat přes víc než
 * asi 540 bodů šířky: stojí jako úzké ostré pruhy vedle sebe, v každém totéž video posunuté o kus dál,
 * takže je vidět víc chvil z tábora najednou.
 */
export function CampHero() {
  const reduced = useReducedMotion();
  const { hasCamps } = useHasCamps();
  const sectionRef = useRef<HTMLElement | null>(null);
  const stripRefs = useRef<Array<HTMLVideoElement | null>>([]);
  // První pruh ukazuje úvodní snímek hned. Další se rozsvítí, až mají svůj vlastní snímek.
  const [lit, setLit] = useState<boolean[]>(() => STRIPS.map((_, i) => i === 0));
  const { scrollYProgress } = useScroll({ target: sectionRef, offset: ['start start', 'end start'] });
  const y = useTransform(scrollYProgress, [0, 1], [0, reduced ? 0 : 70]);
  const opacity = useTransform(scrollYProgress, [0, 0.9], [1, reduced ? 1 : 0]);

  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return undefined;
    let inView = false;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const all = () => stripRefs.current.filter((video): video is HTMLVideoElement => Boolean(video));
    const light = (index: number) => setLit((current) => (current[index] ? current : current.map((value, i) => value || i === index)));

    // Pruhy, které jsou na téhle šířce vidět, se načtou, posunou v čase a pustí. Skryté stojí a nic nestahují.
    const sync = () => {
      const shown = all().filter((video) => video.offsetParent !== null);
      for (const video of all()) {
        if (!shown.includes(video) || !inView) video.pause();
      }
      shown.forEach((video, order) => {
        const index = stripRefs.current.indexOf(video);
        const ready = () => {
          if (order > 0 && !video.dataset.shifted && Number.isFinite(video.duration) && video.duration > 0) {
            video.dataset.shifted = '1';
            video.currentTime = (video.duration * order) / shown.length;
          }
          // Kdo má omezený pohyb, vidí stojící snímky.
          if (inView && !reduced) video.play().catch(() => {});
        };
        if (!video.dataset.wired) {
          video.dataset.wired = '1';
          video.addEventListener('seeked', () => light(index));
          video.addEventListener('playing', () => light(index));
        }
        if (video.readyState >= 1) ready();
        else if (!video.dataset.asked) {
          video.dataset.asked = '1';
          video.addEventListener('loadedmetadata', ready, { once: true });
          video.preload = 'auto';
          video.load();
        }
      });
    };

    const observer = new IntersectionObserver(
      ([entry]) => {
        inView = entry.isIntersecting;
        sync();
      },
      { threshold: 0.15 },
    );
    observer.observe(section);
    const onResize = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(sync, 200);
    };
    window.addEventListener('resize', onResize);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', onResize);
      if (resizeTimer) clearTimeout(resizeTimer);
    };
  }, [reduced]);

  return (
    <section ref={sectionRef} className="relative isolate overflow-hidden bg-[#0B0B10]">
      <div className="flex flex-col lg:grid lg:min-h-[min(100svh,860px)] lg:grid-cols-[minmax(0,1fr)_45vw] lg:pl-[max(16px,calc((100vw-1180px)/2))] xl:grid-cols-[minmax(0,1fr)_42vw]">
        {/* stěna z videa: telefon a tablet nahoře přes celou šířku; počítač vpravo přes celou výšku úvodu,
            o jeden ztmavený pruh širší než její sloupec — ten leží pod pravou částí nadpisu */}
        <div className="relative h-[50svh] max-h-[560px] min-h-[300px] sm:h-[52svh] sm:max-h-[640px] lg:order-2 lg:h-auto lg:max-h-none lg:min-h-0">
          <div className="absolute inset-y-0 right-0 grid w-full grid-cols-1 gap-[3px] sm:grid-cols-3 lg:w-[150%] min-[2200px]:w-[133.334%] min-[2200px]:grid-cols-4">
            {STRIPS.map((strip, i) => (
              <div key={strip.id} className={`relative overflow-hidden bg-[#15121f] ${strip.show}`}>
                <video
                  ref={(element) => {
                    stripRefs.current[i] = element;
                  }}
                  src={FILM}
                  poster={i === 0 ? FILM_POSTER : undefined}
                  aria-label={i === 0 ? 'Krátké video z příměstského tábora Team VYS: hry na louce, salta na nafukovací dráze, balancování a běh na dráze' : undefined}
                  aria-hidden={i === 0 ? undefined : true}
                  muted
                  loop
                  playsInline
                  preload="none"
                  className={`h-full w-full object-cover ${i === 0 ? 'camp-wall-first' : `transition-opacity duration-700 ease-out ${lit[i] ? 'opacity-100' : 'opacity-0'}`}`}
                />
                {strip.dim ? (
                  <div aria-hidden className="pointer-events-none absolute inset-0 bg-[linear-gradient(90deg,#0B0B10_0%,rgba(11,11,16,0.9)_40%,rgba(11,11,16,0.8)_100%)]" />
                ) : null}
              </div>
            ))}
          </div>
        </div>

        {/* nadpis: na počítači leží jeho pravá část přes ztmavený pruh videa */}
        <div className="relative z-10 px-5 pb-10 pt-8 sm:px-4 sm:pb-14 sm:pt-10 lg:order-1 lg:flex lg:flex-col lg:justify-center lg:pb-14 lg:pl-0 lg:pr-10 lg:pt-32">
          <motion.div style={{ y, opacity }}>
            <HeroTitle
              title="Parkour tábor plný pohybu, her a výzev"
              accent="her a výzev"
              className="max-w-[13ch] text-balance text-[clamp(2.6rem,11.5vw,4.75rem)] font-black leading-[0.98] tracking-[-0.035em] text-white lg:text-[clamp(4rem,6.6vw,6rem)] xl:text-[clamp(5.25rem,7vw,6rem)]"
            />
            <p className="mt-6 max-w-[26rem] text-pretty text-[17px] font-semibold leading-7 text-white/85 md:text-xl md:leading-8">Pět dní parkouru, her a výletu s&nbsp;trenéry Team&nbsp;VYS.</p>
            <motion.div
              initial={false}
              animate={{ opacity: hasCamps ? 1 : 0, y: hasCamps ? 0 : 8 }}
              transition={{ duration: 0.25, ease: EASE }}
              className="mt-8 h-14"
              aria-hidden={!hasCamps}
            >
              <a
                href="#turnusy"
                tabIndex={hasCamps ? undefined : -1}
                className={`group inline-flex h-14 items-center gap-2 rounded-full bg-white px-7 text-[15px] font-black text-[#0B0B10] transition-transform duration-200 hover:-translate-y-0.5 ${hasCamps ? '' : 'pointer-events-none'}`}
              >
                Termíny a ceny
                <ArrowDown size={18} className="transition-transform duration-200 group-hover:translate-y-0.5" />
              </a>
            </motion.div>
            <p className="mt-7 text-[13px] font-semibold leading-5 text-white/70">Záběry z našeho minulého tábora.</p>
          </motion.div>
        </div>
      </div>
    </section>
  );
}

/* ---------- nabídka: města, mapa a turnusy, nebo „připravujeme" ---------- */

export function CampOffer() {
  const { products, loading } = useAdminCreatedProducts();
  const places = useMemo(() => groupCampsByPlace(products), [products]);

  if (places.length > 0 || loading) {
    return (
      <section id="turnusy" className="section-shell scroll-mt-24 pb-24 pt-12 md:pb-36 md:pt-20">
        {places.length === 0 ? (
          <>
            <h2 className="text-3xl font-black tracking-tight text-white md:text-6xl">{campOfferTitle(1)}</h2>
            <CampPlaceSkeleton />
          </>
        ) : (
          <CampPlaces places={places} />
        )}
      </section>
    );
  }

  return (
    <section id="turnusy" className="section-shell scroll-mt-24 pb-20 pt-12 md:pb-32 md:pt-20">
      <motion.div
        initial={{ opacity: 0, y: 30, scale: 0.98 }}
        whileInView={{ opacity: 1, y: 0, scale: 1 }}
        viewport={{ once: true, margin: '-60px' }}
        transition={{ duration: 0.8, ease: EASE }}
        className="relative overflow-hidden rounded-[2rem] border border-white/10 bg-gradient-to-br from-brand-purple/[0.28] via-[#1a1030] to-[#0B0B10] p-8 md:rounded-[2.5rem] md:p-14"
      >
        {/* vycházející slunce */}
        <motion.div
          aria-hidden
          className="pointer-events-none absolute -right-16 -top-24 h-72 w-72 rounded-full bg-[radial-gradient(circle,#FFB21A_0%,rgba(255,178,26,0.35)_45%,transparent_70%)] md:h-96 md:w-96"
          animate={{ y: [18, -6, 18], scale: [1, 1.06, 1] }}
          transition={{ duration: 7, repeat: Infinity, ease: 'easeInOut' }}
        />
        <div className="relative max-w-2xl">
          <h2 className="text-balance text-4xl font-black leading-[1.02] tracking-tight text-white md:text-6xl">Turnusy na léto připravujeme</h2>
          <p className="mt-5 max-w-lg text-lg font-medium leading-relaxed text-white/70 md:text-xl">
            Jakmile je vypíšeme, najdeš je tady i v aplikaci. Chceš vědět jako první?
          </p>
          <Link
            href="/kontakty"
            className="group mt-8 inline-flex items-center gap-2 rounded-full bg-white px-7 py-4 text-base font-black text-[#0B0B10] transition-transform hover:-translate-y-0.5"
          >
            Napiš nám
            <ArrowRight size={18} className="transition-transform group-hover:translate-x-1" />
          </Link>
        </div>
      </motion.div>
    </section>
  );
}

/* ---------- den na táboře ---------- */

const DAY_COLORS = ['#FFB21A', '#F12BB3', '#B23BFF', '#22D3EE'];
const DAY_MS = 3400;

// Obloha pro čtyři části dne: ráno slunce vychází, přes poledne je nahoře
// a při odpoledním vyzvednutí zapadá za kopec. `t` je poloha na oblouku (0 = východ, 1 = západ).
const SKY = [
  { t: 0.12, top: '#33235F', mid: '#D9739A', low: '#FFD08A', sun: '#FFE7A6', glow: '#FFC36B', r: 17, cloud: 0.5, cloudFill: '#FFE3D2', dusk: 0.25 },
  { t: 0.36, top: '#1B4A8C', mid: '#4C95D4', low: '#C9E6F5', sun: '#FFF9DC', glow: '#FFEFB0', r: 14, cloud: 0.85, cloudFill: '#FFFFFF', dusk: 0 },
  { t: 0.6, top: '#1F5AA6', mid: '#62AEE4', low: '#DDF1FA', sun: '#FFFFFF', glow: '#FFF6CF', r: 13, cloud: 0.9, cloudFill: '#FFFFFF', dusk: 0 },
  { t: 0.975, top: '#2B1150', mid: '#D8447A', low: '#FF9A3D', sun: '#FF6A2A', glow: '#FF4D2E', r: 24, cloud: 0.6, cloudFill: '#FF9E8A', dusk: 0.75 },
];

const sunPoint = (t: number) => ({ x: 30 + t * 240, y: 150 - Math.sin(t * Math.PI) * 112 });

/** Cesta slunce mezi dvěma částmi dne — po oblouku, ne po přímce. Z večera do rána zajde za kopec a vyjde vlevo. */
function sunPath(from: number, to: number) {
  const a = SKY[from].t;
  const b = SKY[to].t;
  const wrap = from === SKY.length - 1 && to === 0;
  const ts = wrap ? [a, 1.05, 1.12, -0.12, -0.05, b] : Array.from({ length: 9 }, (_, i) => a + ((b - a) * i) / 8);
  const points = ts.map(sunPoint);
  return {
    x: points.map((p) => p.x),
    y: points.map((p) => p.y),
    times: wrap ? [0, 0.22, 0.36, 0.64, 0.78, 1] : undefined,
    duration: wrap ? 2.4 : 1.7,
  };
}

/** Malovaná obloha: slunce jede po oblouku, mění barvu a u poslední části dne zapadá za kopec s táborem. */
function CampSky({ from, to }: { from: number; to: number }) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const sky = SKY[to];
  const path = useMemo(() => sunPath(from, to), [from, to]);
  const slow = { duration: 1.6, ease: 'easeInOut' as const };

  return (
    <svg viewBox="0 0 300 200" className="relative block w-full" role="img" aria-label="Slunce nad táborem podle části dne">
      <defs>
        <linearGradient id={`${uid}-sky`} x1="0" y1="0" x2="0" y2="1">
          <motion.stop offset="0" initial={false} animate={{ stopColor: sky.top }} transition={slow} />
          <motion.stop offset="0.5" initial={false} animate={{ stopColor: sky.mid }} transition={slow} />
          <motion.stop offset="0.78" initial={false} animate={{ stopColor: sky.low }} transition={slow} />
        </linearGradient>
        <filter id={`${uid}-soft`} x="-100%" y="-100%" width="300%" height="300%">
          <feGaussianBlur stdDeviation="9" />
        </filter>
        <filter id={`${uid}-cloud`} x="-20%" y="-60%" width="140%" height="220%">
          <feGaussianBlur stdDeviation="2.2" />
        </filter>
      </defs>

      <rect width="300" height="188" fill={`url(#${uid}-sky)`} />

      {/* záře u obzoru — navečer zčervená celé nebe nad kopcem */}
      <motion.ellipse cx="250" cy="146" rx="150" ry="34" fill="#FF7A3D" filter={`url(#${uid}-soft)`} initial={false} animate={{ opacity: sky.dusk }} transition={slow} />

      {/* slunce */}
      <motion.g initial={false} animate={{ x: path.x, y: path.y }} transition={{ duration: path.duration, ease: 'easeInOut', times: path.times }}>
        <motion.circle filter={`url(#${uid}-soft)`} opacity="0.55" initial={false} animate={{ r: sky.r * 2.6, fill: sky.glow }} transition={slow} />
        <motion.circle initial={false} animate={{ r: sky.r, fill: sky.sun }} transition={slow} />
      </motion.g>

      {/* mraky pomalu plují */}
      <motion.g filter={`url(#${uid}-cloud)`} initial={false} animate={{ opacity: sky.cloud, fill: sky.cloudFill }} transition={slow}>
        <motion.g animate={{ x: [0, 22, 0] }} transition={{ duration: 26, repeat: Infinity, ease: 'easeInOut' }}>
          <ellipse cx="78" cy="52" rx="26" ry="7" />
          <ellipse cx="96" cy="46" rx="18" ry="7" />
          <ellipse cx="62" cy="48" rx="14" ry="5" />
        </motion.g>
        <motion.g animate={{ x: [0, -18, 0] }} transition={{ duration: 32, repeat: Infinity, ease: 'easeInOut' }}>
          <ellipse cx="214" cy="84" rx="30" ry="6" />
          <ellipse cx="232" cy="79" rx="16" ry="6" />
        </motion.g>
      </motion.g>

      {/* zadní kopec — za ním slunce zapadá */}
      <path d="M0 140 C30 128 70 124 110 136 C150 148 190 138 230 140 C260 141 285 144 300 146 L300 200 L0 200 Z" fill="#2A1A4A" />
      {/* přední kopec s lesem a stanem */}
      <path d="M0 162 C60 152 110 156 160 163 C210 170 255 156 300 160 L300 200 L0 200 Z" fill="#130c22" />
      <g fill="#130c22">
        <path d="M22 162 l8 -24 l8 24 z M26 150 l4 -14 l4 14 z" />
        <path d="M42 160 l10 -30 l10 30 z M47 146 l5 -17 l5 17 z" />
        <path d="M66 159 l7 -20 l7 20 z" />
        <path d="M270 160 l8 -24 l8 24 z M274 148 l4 -14 l4 14 z" />
      </g>
      <path d="M186 166 L203 141 L220 166 Z" fill="#1D1236" />
      <motion.path d="M199 166 L203 153 L207 166 Z" fill="#FFB21A" initial={false} animate={{ opacity: 0.35 + sky.dusk * 0.85 }} transition={slow} />
    </svg>
  );
}

export function CampDay() {
  const reduced = useReducedMotion();
  const uid = useId();
  const [move, setMove] = useState({ from: 0, to: 0 });
  const active = move.to;
  const setActive = (next: number | ((current: number) => number)) =>
    setMove((current) => {
      const to = typeof next === 'function' ? next(current.to) : next;
      return to === current.to ? current : { from: current.to, to };
    });
  // Rozbalená část dne. Dokud návštěvník nic neudělá, den běží sám a jen přesvěcuje řádky;
  // podrobnosti se otevřou až na klepnutí, ať se stránka sama nehýbe pod rukama.
  const [open, setOpen] = useState<number | null>(null);
  const [auto, setAuto] = useState(true);
  const [inView, setInView] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { threshold: 0.3 });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const running = auto && inView && !reduced;

  useEffect(() => {
    if (!running) return;
    const id = window.setTimeout(() => setActive((i) => (i + 1) % campSchedule.length), DAY_MS);
    return () => window.clearTimeout(id);
  }, [running, active]);

  const slot = campSchedule[active];

  return (
    <div ref={ref} className="grid items-start gap-10 lg:grid-cols-[0.9fr_1.1fr] lg:gap-16">
      <motion.div
        initial={{ opacity: 0, y: 40 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, margin: '-80px' }}
        transition={{ duration: 0.8, ease: EASE }}
        className="relative mx-auto w-full max-w-[460px] overflow-hidden rounded-[2rem] border border-white/10 bg-[#130c22] lg:sticky lg:top-28"
      >
        <CampSky from={Math.min(move.from, SKY.length - 1)} to={Math.min(active, SKY.length - 1)} />
        <div className="relative -mt-px bg-[#130c22] px-7 pb-7 pt-2">
          <motion.p key={slot.time} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease: EASE }} className="text-4xl font-black tracking-tight text-white md:text-5xl" style={{ fontVariantNumeric: 'tabular-nums' }}>
            {slot.time}
          </motion.p>
          <p className="mt-1 text-lg font-bold text-white/70">{slot.title}</p>
        </div>
      </motion.div>

      <div>
        <ol className="space-y-2">
          {campSchedule.map((item, i) => {
            const lit = i === active;
            const expanded = i === open;
            const panelId = `${uid}-den-${i}`;
            return (
              <motion.li
                key={item.time}
                initial={{ opacity: 0, x: 40 }}
                whileInView={{ opacity: 1, x: 0 }}
                viewport={{ once: true, margin: '-50px' }}
                transition={{ duration: 0.55, delay: i * 0.07, ease: EASE }}
                className={`relative overflow-hidden rounded-3xl border transition-colors duration-300 ${lit ? 'border-white/20 bg-white/[0.07]' : 'border-transparent hover:bg-white/[0.03]'}`}
              >
                <button
                  type="button"
                  onMouseEnter={() => {
                    setActive(i);
                    setAuto(false);
                  }}
                  onClick={() => {
                    setActive(i);
                    setAuto(false);
                    setOpen((current) => (current === i ? null : i));
                  }}
                  aria-expanded={expanded}
                  aria-controls={panelId}
                  className="flex w-full items-center gap-4 px-4 py-4 text-left md:gap-6 md:px-6 md:py-5"
                >
                  <motion.span
                    animate={{ scale: lit && !reduced ? 1 : 0.86, opacity: lit ? 1 : 0.6 }}
                    transition={{ type: 'spring', stiffness: 300, damping: 22 }}
                    className="flex h-14 w-[4.6rem] shrink-0 items-center justify-center rounded-2xl text-lg font-black text-[#0B0B10] md:h-16 md:w-20 md:text-xl"
                    style={{ background: DAY_COLORS[i], fontVariantNumeric: 'tabular-nums' }}
                  >
                    {item.time.slice(0, 5)}
                  </motion.span>
                  <span className="min-w-0 flex-1">
                    <span className={`block text-xl font-black leading-tight tracking-tight transition-colors duration-300 md:text-3xl ${lit ? 'text-white' : 'text-white/70'}`}>{item.title}</span>
                    <span className={`mt-1 block text-[15px] font-medium leading-6 transition-colors duration-300 md:text-base ${lit ? 'text-white/80' : 'text-white/70'}`}>{item.text}</span>
                  </span>
                  <ChevronDown size={22} className={`shrink-0 transition-transform duration-200 ${expanded ? 'rotate-180 text-white' : 'text-white/70'}`} />
                </button>

                <AnimatePresence initial={false}>
                  {expanded ? (
                    <motion.div
                      key="podrobnosti"
                      id={panelId}
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: 'auto', opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      transition={{ duration: 0.25, ease: EASE }}
                      className="overflow-hidden"
                    >
                      <ul className="grid gap-3 px-5 pb-6 pt-1 md:pb-7 md:pl-[8rem] md:pr-8">
                        {item.details.map((detail) => (
                          <li key={detail} className="flex items-start gap-3 text-[15px] font-medium leading-6 text-white/85 md:text-base md:leading-7">
                            <span aria-hidden className="mt-[11px] h-[3px] w-3.5 shrink-0 rounded-full md:mt-[13px]" style={{ background: DAY_COLORS[i] }} />
                            {detail}
                          </li>
                        ))}
                      </ul>
                    </motion.div>
                  ) : null}
                </AnimatePresence>

                {lit && running ? (
                  <motion.span
                    key={`bar-${active}`}
                    className="absolute bottom-0 left-0 h-1 rounded-full"
                    style={{ background: DAY_COLORS[i] }}
                    initial={{ width: '0%' }}
                    animate={{ width: '100%' }}
                    transition={{ duration: DAY_MS / 1000, ease: 'linear' }}
                  />
                ) : null}
              </motion.li>
            );
          })}
        </ol>

        <p className="mt-7 max-w-xl px-4 text-[15px] font-medium leading-6 text-white/70 md:px-6 md:text-base md:leading-7">
          Jeden den v týdnu je místo tréninku výlet. Podrobný program svého turnusu najdeš před táborem v aplikaci Team VYS mezi dokumenty tábora.
        </p>
      </div>
    </div>
  );
}

/* ---------- čím jsme jiní: co u nás odpadá a co je místo toho ---------- */

// Řádky svítící podle posunu stránky jsou na Kontaktech (telefonní linky) — tady je záměrně jiná podoba.
const DIFFERENCES = [
  {
    old: 'Papíry první ráno',
    title: 'Přihláška v aplikaci',
    text: 'Podepíšeš ji v telefonu, údaje dítěte jsou předvyplněné. První ráno už nic nevyplňuješ.',
  },
  {
    old: 'Jen hlídání',
    title: 'Každý den trénink',
    text: 'Parkour s trenéry Team VYS, od bezpečných dopadů po přeskoky.',
  },
  {
    old: 'Shánění potvrzení',
    title: 'Potvrzení pro pojišťovnu',
    text: 'Potvrzení o platbě si stáhneš v aplikaci u své platby. Hodí se k žádosti o příspěvek od pojišťovny nebo zaměstnavatele.',
  },
];

export function CampDifferences() {
  const reduced = useReducedMotion();
  return (
    <ul className="grid gap-12 md:grid-cols-3 md:gap-10 lg:gap-14">
      {DIFFERENCES.map((item, i) => (
        // Stav „na obrazovce" hlídá celý sloupec a škrt ho přebírá: samotná čára má na začátku nulovou šířku,
        // takže by ji prohlížeč jako viditelnou nikdy neohlásil.
        <motion.li
          key={item.title}
          initial={reduced ? false : 'hidden'}
          whileInView="shown"
          viewport={{ once: true, margin: '-60px' }}
          variants={{ hidden: { opacity: 0, y: 24 }, shown: { opacity: 1, y: 0 } }}
          transition={{ duration: 0.5, delay: i * 0.08, ease: EASE }}
        >
          <p className="relative inline-block text-xl font-bold leading-7 text-white/75 md:text-2xl md:leading-8">
            <span className="sr-only">Místo: </span>
            {item.old}
            {/* škrt se přetáhne přes větu, až na ni návštěvník dojede */}
            <motion.span
              aria-hidden
              className="absolute -inset-x-1.5 top-[56%] h-[2px] origin-left rounded-full bg-[#F12BB3]"
              variants={{ hidden: { scaleX: 0 }, shown: { scaleX: 1 } }}
              transition={{ duration: 0.45, delay: 0.25 + i * 0.12, ease: EASE }}
            />
          </p>
          <h3 className="mt-3 text-balance text-[2rem] font-black leading-[1.05] tracking-tight text-white md:text-[2.25rem] lg:text-[2.75rem]">{item.title}</h3>
          <p className="mt-4 max-w-md text-base font-medium leading-7 text-white/70 md:text-lg md:leading-8">{item.text}</p>
        </motion.li>
      ))}
    </ul>
  );
}

/* ---------- závěr: s vypsaným turnusem zve do aplikace, jinak k napsání ---------- */

export function CampCta() {
  const { hasCamps, loading } = useHasCamps();
  if (hasCamps || loading) {
    return <SubpageCta title="Přihlas dítě" highlight="na tábor" ctaHref="/aplikace" ctaLabel="Přihlásit v aplikaci" secondaryHref="/kontakty" secondaryLabel="Mám dotaz" />;
  }
  return <SubpageCta title="Chceš vědět o táboře" highlight="jako první?" ctaHref="/kontakty" ctaLabel="Napiš nám" secondaryHref="/krouzky" secondaryLabel="Zatím zkus kroužek" />;
}
