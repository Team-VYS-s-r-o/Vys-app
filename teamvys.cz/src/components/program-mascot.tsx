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

const EASE = [0.22, 1, 0.36, 1] as const;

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
  const plain = title.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return RULES.find(([pattern]) => pattern.test(plain))?.[1] ?? 'hello';
}

const SHORT_CLIP_S = 2.5;

/** Jak dlouho klip u části běží (krátké dvakrát) — podle toho jede proužek pod vybraným řádkem. */
const DWELL_S: Record<MascotClip, number> = { hello: 4.6, warm: 4.6, show: 3.3, workshop: 4.4, challenge: 3.4, stretch: 2.6, merch: 3.9 };
export const mascotDwellSeconds = (clip: MascotClip) => DWELL_S[clip];

const base = (clip: MascotClip) => `/workshopy/program/${clip}`;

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
  const plays = useRef(0);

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
      onEnded={(event) => {
        // Krátký klip (pod 2,5 s) se přehraje dvakrát, ať se část nepřepne dřív, než si ji člověk přečte.
        const video = event.currentTarget;
        plays.current += 1;
        if (video.duration < SHORT_CLIP_S && plays.current < 2) {
          video.currentTime = 0;
          video.play().catch(() => undefined);
          return;
        }
        onEnded();
      }}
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
    <div
      aria-hidden
      className="relative h-full w-full"
      style={{
        // Okraj do ztracena: klipy od pasu nahoru končí hranou záběru, ta se tu rozplyne.
        maskImage: 'radial-gradient(circle closest-side, #000 82%, transparent 96%)',
        WebkitMaskImage: 'radial-gradient(circle closest-side, #000 82%, transparent 96%)',
      }}
    >
      <AnimatePresence initial={false}>
        <motion.div
          key={`${index}-${clip}`}
          className="absolute inset-0"
          initial={{ opacity: 0, scale: 0.86, y: 14 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.94 }}
          transition={{ duration: 0.38, ease: EASE }}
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
