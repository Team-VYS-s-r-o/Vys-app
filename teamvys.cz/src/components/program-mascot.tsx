'use client';

import { AnimatePresence, motion } from 'framer-motion';
import { useEffect, useRef } from 'react';

/**
 * Kocour uprostřed ciferníku programu: ke každé části workshopu krátké video
 * s průhledným pozadím (rozcvička, salto, merch…). Klip se vybírá podle názvu
 * části, takže funguje i u workshopu založeného v adminu.
 *
 * Soubory: `public/workshopy/program/<klip>.mov` (HEVC s alfou pro Safari),
 * `.webm` (VP9 s alfou pro ostatní) a `.webp` (první snímek).
 */

export type MascotClip = 'hello' | 'warm' | 'show' | 'workshop' | 'challenge' | 'stretch' | 'merch';

/** Pořadí je důležité: první shoda vyhrává. Názvy se porovnávají bez diakritiky. */
const RULES: [RegExp, MascotClip][] = [
  [/rozcvi|zahrat|zahriv|warm/, 'warm'],
  [/protah|protaz|strec|stretch|zklidn|uvoln/, 'stretch'],
  [/merch|obchod|stanek|autogram|podpis|foceni/, 'merch'],
  [/challenge|vyzv|soutez|battle|zavod/, 'challenge'],
  [/vystoup|show|exhib|ukazk|predved/, 'show'],
  [/workshop|trik|trenink|nauc|salt|skok/, 'workshop'],
];

export function mascotClipFor(title: string): MascotClip {
  const plain = title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return RULES.find(([pattern]) => pattern.test(plain))?.[1] ?? 'hello';
}

const base = (clip: MascotClip) => `/workshopy/program/${clip}`;

/** Délka klipů v sekundách — podle ní jede proužek pod vybraným řádkem. */
const DWELL_S: Record<MascotClip, number> = { hello: 4.5, warm: 4.4, show: 4.7, workshop: 4.3, challenge: 5, stretch: 5, merch: 4.8 };
export const mascotDwellSeconds = (clip: MascotClip) => DWELL_S[clip];

function Sources({ clip }: { clip: MascotClip }) {
  return (
    <>
      {/* Safari bere HEVC s alfou (.mov přes video/quicktime, Chrome a Firefox ho přeskočí). */}
      <source src={`${base(clip)}.mov`} type="video/quicktime" />
      <source src={`${base(clip)}.webm`} type="video/webm" />
    </>
  );
}

function Clip({ clip, playing, loop, onEnded }: { clip: MascotClip; playing: boolean; loop: boolean; onEnded: () => void }) {
  const ref = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    if (playing) video.play().catch(() => undefined);
    else video.pause();
    // `loop` v závislostech: kdo část vybere ručně po dohrání klipu, uvidí ho znovu.
  }, [playing, loop]);

  return (
    <video
      ref={ref}
      muted
      playsInline
      preload="auto"
      loop={loop}
      poster={`${base(clip)}.webp`}
      onEnded={onEnded}
      className="h-full w-full select-none object-contain"
    >
      <Sources clip={clip} />
    </video>
  );
}

export function ProgramMascot({
  clip,
  next,
  index,
  playing,
  loop,
  still,
  onEnded,
}: {
  clip: MascotClip;
  /** Klip další části — načte se dopředu, aby střídání neškubalo. */
  next?: MascotClip;
  /** Pořadí části: i dvě části se stejným klipem se přehrají každá zvlášť. */
  index: number;
  playing: boolean;
  loop: boolean;
  /** Omezený pohyb: jen obrázek, žádné video. */
  still: boolean;
  onEnded: () => void;
}) {
  useEffect(() => {
    if (still || !next || next === clip) return;
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    for (const [ext, type] of [['mov', 'video/quicktime'], ['webm', 'video/webm']] as const) {
      const source = document.createElement('source');
      source.src = `${base(next)}.${ext}`;
      source.type = type;
      video.appendChild(source);
    }
    video.load();
    return () => {
      video.removeAttribute('src');
      video.replaceChildren();
    };
  }, [next, clip, still]);

  return (
    <div aria-hidden className="relative h-full w-full">
      {/* Každý klip začíná i končí ve stejném postoji na stejném místě, takže stačí krátké prolnutí. */}
      <AnimatePresence initial={false}>
        <motion.div
          key={`${index}-${clip}`}
          className="absolute inset-0"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.22, ease: 'linear' }}
        >
          {still ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={`${base(clip)}.webp`} alt="" className="h-full w-full select-none object-contain" />
          ) : (
            <Clip clip={clip} playing={playing} loop={loop} onEnded={onEnded} />
          )}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}
