'use client';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { ArrowRight, ArrowUpRight, ChevronLeft, ChevronRight } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';

import { CampMap, type CampMapMode, type CampPin } from '@/components/camp-map';
import type { ParentProduct } from '@/lib/portal-content';
import { usePublicCoaches, type PublicCoachSummary } from '@/lib/use-public-coaches';

/**
 * Nabídka táborů na stránce Tábory (třetí podoba, David 24. 12. 2026):
 * vlevo pás karet měst, který jde posouvat prstem, vpravo mapa všech měst.
 * Vybrané město (posunem, šipkou nebo klikem na mapě) má pod tím své turnusy
 * a podrobnosti. Dva turnusy v jednom městě = dva očíslované řádky, na mapě
 * číslo u loga a „2 turnusy" pod jménem.
 *
 * Všechno leží přímo na tmavé stránce, bez světlé karty kolem. Pod turnusy stojí
 * tři údaje (kdy, věk, skupina) a podrobnosti v záložkách — podobu čistě textem
 * s rozbalovacími řádky David 24. 12. 2026 odmítl („to předtím bylo lepší").
 * Položky v záložkách jsou bez obrázků (ikony z knihovny mu připadaly „AI").
 * Fotky z táborů sem nepatří.
 */

const EASE = [0.22, 1, 0.36, 1] as const;
const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[#C084FC] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0B0B10]';

/* ---------- města ---------- */

type CityVisual = {
  photo: string;
  alt: string;
  /** Autor a licence — u CC BY a CC BY-SA je uvedení povinné. Zdroje: `teamvys.cz/zdroje-fotek-mest.md`. */
  credit: string;
  creditUrl: string;
  /** Která část fotky má zůstat vidět při ořezu (CSS object-position). */
  focus?: string;
};

// Nové město: fotka do `public/mesta/`, řádek sem a do `zdroje-fotek-mest.md`. Bez fotky scéna ukáže jméno města na barevné ploše.
const CITY_VISUALS: Record<string, CityVisual> = {
  prostejov: {
    photo: '/mesta/prostejov.jpg',
    alt: 'Věž prostějovské radnice proti modré obloze',
    credit: 'Foto: Teriii14, CC BY-SA 4.0, oříznuto',
    creditUrl: 'https://commons.wikimedia.org/wiki/File:Prost%C4%9Bjov_-_radnice.jpg',
    focus: 'center 65%',
  },
  brandys: {
    photo: '/mesta/brandys.jpg',
    alt: 'Zámek v Brandýse nad Labem s věží a červenou střechou',
    credit: 'Foto: SchiDD, CC BY-SA 4.0, oříznuto',
    creditUrl: 'https://commons.wikimedia.org/wiki/File:Brandeis-Schloss2.jpg',
    focus: '12% center',
  },
  jesenik: {
    photo: '/mesta/jesenik.jpg',
    alt: 'Radnice s věží na Masarykově náměstí v Jeseníku',
    credit: 'Foto: Ajemmirek, CC BY-SA 4.0, oříznuto',
    creditUrl: 'https://commons.wikimedia.org/wiki/File:Jesen%C3%ADk-radnice.JPG',
    focus: 'center top',
  },
  olomouc: {
    photo: '/mesta/olomouc.jpg',
    alt: 'Radnice na Horním náměstí v Olomouci proti modré obloze',
    credit: 'Foto: Scotch Mist, CC BY-SA 4.0, oříznuto',
    creditUrl: 'https://commons.wikimedia.org/wiki/File:Olomouc_24.jpg',
    focus: 'right top',
  },
  sumperk: {
    photo: '/mesta/sumperk.jpg',
    alt: 'Radnice s věží na náměstí Míru v Šumperku',
    credit: 'Foto: Vlach Pavel, CC BY-SA 4.0, oříznuto',
    creditUrl: 'https://commons.wikimedia.org/wiki/File:%C5%A0umperk_(21).jpg',
    focus: 'center top',
  },
  vyskov: {
    photo: '/mesta/vyskov.jpg',
    alt: 'Věž radnice a morový sloup na Masarykově náměstí ve Vyškově',
    credit: 'Foto: Karel Frydrýšek, CC BY-SA 4.0, oříznuto',
    creditUrl: 'https://commons.wikimedia.org/wiki/File:Masarykovo_n%C3%A1m%C4%9Bst%C3%AD,_Vy%C5%A1kov,_okres_Vy%C5%A1kov.jpg',
    focus: 'center 8%',
  },
};

// Města, kde tábor chystáme, ale ještě nemá vypsaný turnus (David 24. 12. 2026). Na mapě stojí jako
// „Připravujeme". Jakmile město dostane v adminu první turnus, z tohohle seznamu se na mapě samo přepne
// na běžné město — smazat ho odsud je potřeba jen tehdy, když se tábor konat nebude.
const PLANNED_CITIES: { city: string; lat: number; lng: number }[] = [
  { city: 'Brandýs nad Labem', lat: 50.1866, lng: 14.6627 },
  { city: 'Jeseník', lat: 50.2294, lng: 17.2047 },
  { city: 'Olomouc', lat: 49.5938, lng: 17.2509 },
  { city: 'Šumperk', lat: 49.9653, lng: 16.9706 },
  { city: 'Vyškov', lat: 49.2775, lng: 16.999 },
];

function slug(value: string) {
  return value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}

/** „Brandýs" i „Brandýs nad Labem" najdou stejnou fotku. */
function cityVisual(city: string): CityVisual | undefined {
  const key = slug(city);
  if (!key) return undefined;
  if (CITY_VISUALS[key]) return CITY_VISUALS[key];
  const match = Object.keys(CITY_VISUALS).find((name) => key.startsWith(name) || name.startsWith(key));
  return match ? CITY_VISUALS[match] : undefined;
}

/* ---------- termín, cena, místa ---------- */

type Range = { from: Date; to: Date; days: number };

/** „26. 7. – 30. 7. 2027" → data a počet dní. Jiný zápis vrátí null a scéna ukáže text tak, jak je v adminu. */
function parseRange(meta: string): Range | null {
  const match = meta.match(/(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})?\s*[–—-]\s*(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/);
  if (!match) return null;
  const year = Number(match[6]);
  const from = new Date(Date.UTC(Number(match[3] ?? year), Number(match[2]) - 1, Number(match[1])));
  const to = new Date(Date.UTC(year, Number(match[5]) - 1, Number(match[4])));
  const days = Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1;
  return days > 0 && days < 32 ? { from, to, days } : null;
}

/** „26.–30. 7. 2027" — s pevnými mezerami, ať se datum nikdy nerozlomí. */
function rangeLabel(meta: string) {
  const range = parseRange(meta);
  if (!range) return meta;
  const [d1, m1] = [range.from.getUTCDate(), range.from.getUTCMonth() + 1];
  const [d2, m2, year] = [range.to.getUTCDate(), range.to.getUTCMonth() + 1, range.to.getUTCFullYear()];
  return m1 === m2 ? `${d1}.–${d2}.\u00a0${m2}.\u00a0${year}` : `${d1}.\u00a0${m1}.\u00a0–\u00a0${d2}.\u00a0${m2}.\u00a0${year}`;
}

/** „26.–30. 7." — krátká podoba bez roku pro výběr města. */
function shortRangeLabel(meta: string) {
  const range = parseRange(meta);
  if (!range) return meta;
  const [d1, m1] = [range.from.getUTCDate(), range.from.getUTCMonth() + 1];
  const [d2, m2] = [range.to.getUTCDate(), range.to.getUTCMonth() + 1];
  return m1 === m2 ? `${d1}.–${d2}.\u00a0${m2}.` : `${d1}.\u00a0${m1}.\u00a0–\u00a0${d2}.\u00a0${m2}.`;
}

const nbsp = (value: string) => value.replace(/ /g, '\u00a0');

type Spots = { text: string; tone: 'calm' | 'warm' | 'full' };

/**
 * Prázdný turnus se nechlubí nulou („0/30"): dokud je volno, stačí říct, že volno je.
 * Číslo se ukáže, až když místa ubývají — tehdy pomáhá rozhodnout se.
 */
function spotsLeft(current: number, total: number): Spots | null {
  if (!total || total <= 0) return null;
  const free = Math.max(0, total - current);
  if (free === 0) return { text: 'Obsazeno', tone: 'full' };
  if (free === 1) return { text: 'Poslední místo', tone: 'warm' };
  if (free <= 4) return { text: `Poslední ${free}\u00a0místa`, tone: 'warm' };
  if (free === 5) return { text: 'Posledních 5\u00a0míst', tone: 'warm' };
  if (current / total >= 0.5) return { text: `Zbývá ${free}\u00a0míst z\u00a0${total}`, tone: 'warm' };
  return { text: 'Volná místa', tone: 'calm' };
}

/* ---------- seskupení podle místa ---------- */

export type CampPlace = { key: string; lead: ParentProduct; turnusy: ParentProduct[] };

export function groupCampsByPlace(products: ParentProduct[]): CampPlace[] {
  const byPlace = new Map<string, ParentProduct[]>();
  for (const product of products) {
    if (product.type !== 'Tabor') continue;
    const key = `${slug(product.city)}-${slug(product.venue)}`;
    byPlace.set(key, [...(byPlace.get(key) ?? []), product]);
  }
  const start = (product: ParentProduct) => parseRange(product.primaryMeta)?.from.getTime() ?? 0;
  return [...byPlace.entries()]
    .map(([key, list]) => {
      const turnusy = [...list].sort((a, b) => start(a) - start(b));
      return { key, lead: turnusy[0], turnusy };
    })
    .sort((a, b) => a.lead.city.localeCompare(b.lead.city, 'cs') || start(a.lead) - start(b.lead));
}

/* ---------- plynulá změna výšky ---------- */

/** Obal, který výšku obsahu nepřeskočí, ale dojede k ní (jiné město má jiný počet turnusů). */
function AutoHeight({ children }: { children: ReactNode }) {
  const inner = useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = useState<number | 'auto'>('auto');

  useEffect(() => {
    const el = inner.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <motion.div initial={false} animate={{ height }} transition={{ duration: 0.25, ease: EASE }} className="overflow-hidden">
      <div ref={inner}>{children}</div>
    </motion.div>
  );
}


/* ---------- turnus ---------- */

function TurnusRow({ product, order, alone }: { product: ParentProduct; order: number; alone: boolean }) {
  const range = parseRange(product.primaryMeta);
  const perDay = range && product.price > 0 ? Math.round(product.price / range.days) : null;
  const spots = spotsLeft(product.capacityCurrent, product.capacityTotal);
  const full = spots?.tone === 'full';
  const big = `whitespace-nowrap text-[1.75rem] font-black leading-none tracking-tight md:text-[2rem] xl:text-[2.5rem] ${full ? 'text-white/60' : 'text-white'}`;

  return (
    // Víc turnusů pod sebou: sloupce mají pevnou šířku, ať pořadí, data i ceny stojí přesně pod sebou.
    // Na tabletu se čtyři sloupce nevejdou (datum by vjelo do ceny) — pořadí turnusu tam stojí nad řádkem.
    <li
      className={`grid gap-x-6 gap-y-4 py-7 first:pt-0 md:grid-cols-[minmax(0,1fr)_auto_auto] md:items-center md:py-8 lg:gap-x-10 ${
        alone ? '' : 'lg:grid-cols-[8.5rem_minmax(0,1fr)_auto_11.5rem] xl:grid-cols-[9.5rem_minmax(0,1fr)_auto_11.5rem]'
      }`}
    >
      {/* Pořadí turnusu je skoro stejně velké jako datum — dva turnusy se nedají splést. */}
      {alone ? null : (
        <p
          className={`-mb-1 whitespace-nowrap text-xl font-black leading-none tracking-tight md:col-span-full md:text-[1.375rem] lg:col-span-1 lg:mb-0 lg:self-start lg:text-2xl lg:leading-[2rem] xl:text-[1.75rem] xl:leading-[2.5rem] ${
            full ? 'text-white/60' : 'bg-gradient-to-r from-[#C084FC] to-[#F12BB3] bg-clip-text text-transparent'
          }`}
        >{`${order}.\u00a0turnus`}</p>
      )}

      <div>
        <p className={big}>{rangeLabel(product.primaryMeta)}</p>
        {spots && !full ? (
          <p className={`mt-2.5 text-[15px] font-bold leading-5 md:text-base ${spots.tone === 'warm' ? 'text-[#FFB21A]' : 'text-white/70'}`}>{spots.text}</p>
        ) : null}
      </div>

      <div className="flex items-baseline gap-3 md:block md:text-right">
        <p className={big}>{nbsp(product.priceLabel)}</p>
        {perDay ? <p className="whitespace-nowrap text-[15px] font-bold leading-5 text-white/70 md:mt-2.5 md:text-base">{`${perDay.toLocaleString('cs-CZ')}\u00a0Kč na\u00a0den`}</p> : null}
      </div>

      {full ? (
        <span className="inline-flex h-14 items-center justify-center rounded-full bg-white/[0.08] px-6 text-[15px] font-black text-white/70">Obsazeno</span>
      ) : (
        <Link
          href="/aplikace"
          aria-label={`Přihlásit dítě na tábor ${product.city}, ${rangeLabel(product.primaryMeta)}`}
          className={`group inline-flex h-14 items-center justify-center gap-2 whitespace-nowrap rounded-full bg-gradient-brand px-6 text-[15px] ${alone ? 'md:px-8' : ''} font-black text-white shadow-[0_14px_40px_-12px_rgba(241,43,179,0.65)] transition-transform duration-200 hover:-translate-y-0.5 ${FOCUS}`}
        >
          <span>
            Přihlásit dítě
            {/* Na tabletu stojí tlačítko vedle data a ceny — delší text by se tam nevešel. */}
            {alone ? <span className="md:hidden lg:inline">{' v\u00a0aplikaci'}</span> : null}
          </span>
          <ArrowRight size={18} className="transition-transform duration-200 group-hover:translate-x-0.5" />
        </Link>
      )}
    </li>
  );
}

/* ---------- podrobnosti v záložkách ---------- */

/**
 * Položky „V ceně" a „Co s sebou" píše správce volným textem. Stojí v linkované mřížce
 * jako řádky tabulky — bez obrázků, bez teček a bez fajfek.
 */
function PlainList({ items }: { items: string[] }) {
  return (
    <ul className="grid gap-x-10 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((item) => (
        <li key={item} className="border-b border-white/10 py-3.5 text-base font-semibold leading-6 text-white md:py-4 md:text-[17px] md:leading-7">
          {item}
        </li>
      ))}
    </ul>
  );
}

// Platí pro každý tábor: jsou to výchozí dokumenty klubu pro typ Tábor.
const SIGNUP_STEPS = [
  { title: 'Přihláška', text: 'V aplikaci vybereš turnus a podepíšeš přihlášku. Údaje dítěte jsou předvyplněné.' },
  { title: 'Platba', text: 'Zaplatíš kartou přímo v aplikaci.' },
  { title: 'Dokumenty', text: 'Po zaplacení doplníš zdravotní dotazník a prohlášení k odchodu dítěte a lékům. Pak se ti ukáže vstupenka s QR kódem.' },
];

// Tyhle údaje z adminu už stránka ukazuje jinde (termín, čas, věk, skupina) nebo je říká záložka „Jak se přihlásit".
const SHOWN_ELSEWHERE = new Set(['termin', 'cas', 'vek', 'kapacita', 'dokumenty', 'cena', 'misto']);

type InfoTab = { id: string; label: string; body: ReactNode };

function PlaceInfo({ product, coaches }: { product: ParentProduct; coaches: PublicCoachSummary[] }) {
  const uid = useId();
  const reduced = useReducedMotion();
  const included = (product.includedItems ?? []).filter(Boolean);
  const bring = (product.bringItems ?? []).filter(Boolean);
  const focus = product.trainingFocus.filter(Boolean).slice(0, 5);
  const extra = (product.importantInfo ?? []).filter((item) => item.label && item.value && !SHOWN_ELSEWHERE.has(slug(item.label)));
  const notes = [
    ...(focus.length > 0 ? [{ label: 'Na co se zaměříme', value: focus.join(', ') }] : []),
    ...(coaches.length > 0 ? [{ label: 'Trenéři tábora', value: coaches.map((coach) => coach.name).join(', ') }] : []),
    ...extra,
  ];

  const tabs: InfoTab[] = [
    ...(included.length > 0 ? [{ id: 'cena', label: 'V ceně', body: <PlainList items={included} /> }] : []),
    ...(bring.length > 0 ? [{ id: 'sebou', label: 'Co s sebou', body: <PlainList items={bring} /> }] : []),
    {
      id: 'prihlaska',
      label: 'Jak se přihlásit',
      body: (
        <>
          <ol className="grid gap-x-10 gap-y-7 md:grid-cols-3">
            {SIGNUP_STEPS.map((step, i) => (
              <li key={step.title} className="flex gap-4">
                <span aria-hidden className="bg-gradient-to-br from-[#C084FC] to-[#F12BB3] bg-clip-text text-[2.75rem] font-black leading-[0.9] text-transparent" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {i + 1}
                </span>
                <span>
                  <span className="block text-lg font-black text-white">{step.title}</span>
                  <span className="mt-1.5 block text-base font-medium leading-6 text-white/75">{step.text}</span>
                </span>
              </li>
            ))}
          </ol>
          {/* Totéž krok za krokem ve videu z aplikace, níž na stránce. */}
          <a
            href="#navod-tabor"
            onClick={(event) => {
              const target = document.getElementById('navod-tabor');
              if (!target) return;
              event.preventDefault();
              target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
            }}
            className={`mt-8 inline-flex rounded text-base font-bold text-white underline decoration-[#F12BB3] decoration-2 underline-offset-[6px] transition-colors hover:text-[#F9A8D4] ${FOCUS}`}
          >
            Podívat se na video návod
          </a>
        </>
      ),
    },
    ...(product.description || notes.length > 0
      ? [
          {
            id: 'vedet',
            label: 'Dobré vědět',
            body: (
              <div className="grid gap-x-12 gap-y-7 lg:grid-cols-2">
                {product.description ? <p className="text-base font-medium leading-7 text-white/85 md:text-[17px] md:leading-8">{product.description}</p> : null}
                {notes.length > 0 ? (
                  <dl className="grid gap-5">
                    {notes.map((note) => (
                      <div key={note.label}>
                        <dt className="text-base font-black text-white">{note.label}</dt>
                        <dd className="mt-1.5 text-base font-medium leading-6 text-white/75">{note.value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
              </div>
            ),
          },
        ]
      : []),
  ];

  const [active, setActive] = useState(tabs[0].id);
  const current = tabs.find((tab) => tab.id === active) ?? tabs[0];

  return (
    <div className="border-t border-white/10 pt-6 md:pt-7">
      <div role="tablist" aria-label="Podrobnosti tábora" className="flex flex-wrap gap-x-7 gap-y-1 md:gap-x-9">
        {tabs.map((tab) => {
          const selected = tab.id === current.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`${uid}-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`${uid}-panel`}
              onClick={() => setActive(tab.id)}
              className={`relative rounded-md py-2.5 text-base font-black transition-colors duration-200 md:text-lg ${selected ? 'text-white' : 'text-white/70 hover:text-white'} ${FOCUS}`}
            >
              {tab.label}
              {selected ? <motion.span layoutId={`${uid}-line`} className="absolute inset-x-0 bottom-0 h-[3px] rounded-full bg-gradient-to-r from-[#C084FC] to-[#F12BB3]" transition={{ duration: 0.25, ease: EASE }} /> : null}
            </button>
          );
        })}
      </div>

      {/* Nová záložka se jen rozsvítí a výška k ní dojede — bez čekání na odchod staré (viz past u turnusů). */}
      <AutoHeight>
        <motion.div
          key={current.id}
          role="tabpanel"
          id={`${uid}-panel`}
          aria-labelledby={`${uid}-tab-${current.id}`}
          initial={{ opacity: 0, y: reduced ? 0 : 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.22, ease: EASE }}
          className="pb-1 pt-5 md:pt-6"
        >
          {current.body}
        </motion.div>
      </AutoHeight>
    </div>
  );
}

/** Údaj s popiskem. `wide` = na telefonu přes celou šířku (čas je dlouhý), věk a skupina stojí vedle sebe pod ním. */
function Fact({ label, value, wide }: { label: string; value: string; wide?: boolean }) {
  return (
    <div className={wide ? 'col-span-2 sm:col-span-1' : undefined}>
      <dt className="text-[13px] font-bold leading-5 text-white/70">{label}</dt>
      <dd className="mt-0.5 text-base font-black leading-6 text-white md:text-[17px]">{value}</dd>
    </div>
  );
}

/* ---------- karta města v posuvném pásu ---------- */

/** Co stojí pod jménem města: jeden termín, nebo počet turnusů s oběma daty. */
function whenLine(place: CampPlace) {
  const { turnusy } = place;
  if (turnusy.length === 1) return rangeLabel(turnusy[0].primaryMeta);
  const word = turnusy.length < 5 ? 'turnusy' : 'turnusů';
  if (turnusy.length === 2) return `${turnusy.length}\u00a0${word}: ${shortRangeLabel(turnusy[0].primaryMeta)} a\u00a0${shortRangeLabel(turnusy[1].primaryMeta)}`;
  return `${turnusy.length}\u00a0${word}, první ${shortRangeLabel(turnusy[0].primaryMeta)}`;
}

/** Krátká podoba pro štítek na mapě. */
function pinNote(place: CampPlace) {
  const { turnusy } = place;
  const open = turnusy.filter((product) => !(product.capacityTotal > 0 && product.capacityCurrent >= product.capacityTotal));
  if (open.length === 0) return 'Obsazeno';
  if (turnusy.length === 1) return shortRangeLabel(turnusy[0].primaryMeta);
  return `${turnusy.length}\u00a0${turnusy.length < 5 ? 'turnusy' : 'turnusů'}`;
}

function CitySlide({ place, label, active, many, onPick }: { place: CampPlace; label: string; active: boolean; many: boolean; onPick: () => void }) {
  const { lead } = place;
  const visual = cityVisual(lead.city);

  return (
    <article
      data-slide={place.key}
      aria-label={`Tábor ${label}`}
      aria-current={many && active ? 'true' : undefined}
      onClick={active ? undefined : onPick}
      className={`relative h-[250px] shrink-0 snap-start overflow-hidden rounded-[26px] transition-opacity duration-300 md:h-[340px] md:rounded-[34px] lg:h-[440px] ${many ? 'w-[86%] sm:w-[80%] lg:w-[88%]' : 'w-full'} ${active ? 'opacity-100' : 'cursor-pointer opacity-45 hover:opacity-70'} ${visual ? 'bg-[#1c2a55]' : 'bg-[radial-gradient(ellipse_at_top_left,#a855f7_0%,#7c3aed_45%,#3b1687_100%)]'}`}
    >
      {visual ? <Image src={visual.photo} alt={visual.alt} fill sizes="(max-width: 1023px) 86vw, 640px" className="object-cover" style={{ objectPosition: visual.focus ?? 'center' }} /> : null}
      <div aria-hidden className="absolute inset-0 bg-gradient-to-t from-[#0B0B10]/95 via-[#0B0B10]/25 to-transparent" />
      <div className="absolute inset-x-5 bottom-5 md:inset-x-9 md:bottom-8">
        <h3 className="text-balance text-[2.5rem] font-black leading-[0.94] tracking-[-0.035em] text-white md:text-[4.25rem]">{lead.city}</h3>
        <p className="mt-2 text-base font-bold text-white/85 md:mt-3 md:text-xl">{lead.venue}</p>
        <p className="mt-1 text-base font-black text-white md:text-xl">{whenLine(place)}</p>
      </div>
      {visual ? (
        <a
          href={visual.creditUrl}
          target="_blank"
          rel="noreferrer"
          tabIndex={active ? undefined : -1}
          onClick={(event) => event.stopPropagation()}
          className={`absolute right-3 top-3 rounded bg-black/40 px-1.5 py-1 text-[11px] font-semibold leading-none text-white/85 hover:text-white ${FOCUS}`}
        >
          {visual.credit}
        </a>
      ) : null}
    </article>
  );
}

/* ---------- nabídka: pás měst, mapa, turnusy a podrobnosti ---------- */

const ROUND_BUTTON = `inline-flex h-11 w-11 items-center justify-center rounded-full bg-white/[0.09] text-white transition-colors duration-200 hover:bg-white/[0.18] disabled:opacity-35 disabled:hover:bg-white/[0.09] ${FOCUS}`;

export function campOfferTitle(count: number) {
  return count > 1 ? 'Vyber si město' : 'Kde a kdy';
}

export function CampPlaces({ places }: { places: CampPlace[] }) {
  const reduced = Boolean(useReducedMotion());
  const { coachesForIds } = usePublicCoaches();
  const many = places.length > 1;

  const pins = useMemo<CampPin[]>(
    () =>
      places.flatMap((place) =>
        typeof place.lead.latitude === 'number' && typeof place.lead.longitude === 'number'
          ? [{ key: place.key, city: place.lead.city, venue: place.lead.venue, lat: place.lead.latitude, lng: place.lead.longitude, note: pinNote(place), count: place.turnusy.length }]
          : [],
      ),
    [places],
  );

  // Na mapě jsou navíc města, kde tábor teprve chystáme — bez turnusu, jen s nápisem „Připravujeme".
  const mapPins = useMemo<CampPin[]>(() => {
    const open = places.map((place) => slug(place.lead.city)).filter(Boolean);
    const planned = PLANNED_CITIES.filter((item) => {
      const key = slug(item.city);
      return !open.some((city) => city.startsWith(key) || key.startsWith(city));
    }).map((item) => ({ key: `chystame-${slug(item.city)}`, city: item.city, venue: '', lat: item.lat, lng: item.lng, note: 'Připravujeme', count: 0, planned: true }));
    return [...pins, ...planned];
  }, [places, pins]);
  const plannedNames = mapPins.filter((pin) => pin.planned).map((pin) => nbsp(pin.city));

  const [activeKey, setActiveKey] = useState<string>(places[0]?.key ?? '');
  // Víc měst na mapě (i těch chystaných) = mapa nejdřív ukáže všechna. Jediné město = rovnou škola.
  const [mode, setMode] = useState<CampMapMode>(mapPins.length > 1 ? 'all' : 'place');
  // Každý klik na mapě nebo na „Všechna města" mapu znovu srovná, i když se výběr nezměnil (někdo ji mezitím odtáhl).
  const [recenter, setRecenter] = useState(0);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const mapBoxRef = useRef<HTMLDivElement | null>(null);
  const jumping = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frame = useRef(0);

  const current = places.find((place) => place.key === activeKey) ?? places[0];
  const index = current ? places.indexOf(current) : 0;

  /** Posune pás na kartu města. Dokud pás jede, výběr se podle polohy nepřepisuje. */
  const goTo = useCallback(
    (key: string, instant = false) => {
      setActiveKey(key);
      const strip = stripRef.current;
      const slide = strip?.querySelector<HTMLElement>(`[data-slide="${CSS.escape(key)}"]`);
      if (!strip || !slide) return;
      const first = strip.querySelector<HTMLElement>('[data-slide]');
      // Poloha karty v pásu = vzdálenost od první karty (měřeno na obrazovce, ne přes offsetLeft).
      const left = first ? slide.getBoundingClientRect().left - first.getBoundingClientRect().left : 0;
      if (jumping.current) clearTimeout(jumping.current);
      jumping.current = setTimeout(
        () => {
          jumping.current = null;
        },
        instant || reduced ? 120 : 900,
      );
      strip.scrollTo({ left, behavior: instant || reduced ? 'auto' : 'smooth' });
    },
    [reduced],
  );

  // Posun prstem nebo touchpadem: vybrané je město, jehož karta stojí nejblíž levému kraji pásu.
  const onScroll = () => {
    if (jumping.current) return;
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const strip = stripRef.current;
      if (!strip) return;
      const first = strip.querySelector<HTMLElement>('[data-slide]');
      if (!first) return;
      const start = first.getBoundingClientRect().left;
      let best: string | null = null;
      let bestDistance = Infinity;
      strip.querySelectorAll<HTMLElement>('[data-slide]').forEach((slide) => {
        const distance = Math.abs(slide.getBoundingClientRect().left - start - strip.scrollLeft);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = slide.dataset.slide ?? null;
        }
      });
      if (best) setActiveKey((previous) => (previous === best ? previous : (best as string)));
    });
  };

  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      if (jumping.current) clearTimeout(jumping.current);
    },
    [],
  );

  // Odkaz z reklamy nebo ze stránky města může rovnou otevřít své město: /tabory?mesto=olomouc
  useEffect(() => {
    const wanted = slug(new URLSearchParams(window.location.search).get('mesto') ?? '');
    if (!wanted) return;
    const place = places.find((item) => item.key === wanted) ?? places.find((item) => slug(item.lead.city).startsWith(wanted));
    if (!place) return;
    goTo(place.key, true);
    setMode('place');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!current) return null;

  // Dvě místa ve stejném městě se rozliší školou.
  const label = (place: CampPlace) => (places.filter((other) => slug(other.lead.city) === slug(place.lead.city)).length > 1 ? `${place.lead.city}, ${place.lead.venue}` : place.lead.city);

  const { lead, turnusy } = current;
  const hasPin = pins.some((pin) => pin.key === current.key);
  const address = lead.mapQuery && /\d/.test(lead.mapQuery) ? lead.mapQuery : `${lead.venue}, ${lead.city}`;
  const mapHref = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(lead.mapQuery || `${lead.venue} ${lead.city}`)}`;

  // Denní čas („Pondělí až pátek, 8:00–16:00"). Starší tábory mají v tom poli jen popisek bez času.
  const dailyTime = /\d{1,2}[:.]\d{2}/.test(lead.secondaryMeta ?? '') ? lead.secondaryMeta.replace(/(\d)\s*[–-]\s*(\d)/g, '$1\u2060–\u2060$2') : null;
  const age = lead.ageFrom && lead.ageTo ? `${lead.ageFrom}–${lead.ageTo}\u00a0let` : null;
  const group = lead.capacityTotal > 0 ? `nejvýš ${lead.capacityTotal}\u00a0dětí` : null;
  const showSchool = () => {
    setMode('place');
    setRecenter((value) => value + 1);
    mapBoxRef.current?.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
  };

  return (
    <div>
      {/* Nadpis sekce a posun mezi městy */}
      <div className="flex items-end justify-between gap-6">
        <h2 className="text-3xl font-black tracking-tight text-white md:text-6xl">{campOfferTitle(places.length)}</h2>
        {many ? (
          <div className="flex shrink-0 items-center gap-2 pb-0.5 md:gap-3 md:pb-2">
            <button type="button" aria-label="Předchozí město" disabled={index === 0} onClick={() => goTo(places[index - 1].key)} className={ROUND_BUTTON}>
              <ChevronLeft size={22} aria-hidden />
            </button>
            <p aria-live="polite" className="min-w-[3.25rem] text-center text-base font-black text-white" style={{ fontVariantNumeric: 'tabular-nums' }}>
              <span className="sr-only">{`${label(current)}, město `}</span>
              {`${index + 1}\u00a0/\u00a0${places.length}`}
            </p>
            <button type="button" aria-label="Další město" disabled={index === places.length - 1} onClick={() => goTo(places[index + 1].key)} className={ROUND_BUTTON}>
              <ChevronRight size={22} aria-hidden />
            </button>
          </div>
        ) : null}
      </div>

      <div className={`mt-8 grid gap-x-4 gap-y-9 md:mt-12 md:gap-y-12 ${mapPins.length > 0 ? 'lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]' : ''}`}>
        {/* pás měst — na telefonu sahá až ke kraji displeje, ať je vidět kousek další karty */}
        <div
          ref={stripRef}
          onScroll={onScroll}
          role="group"
          aria-roledescription="posuvný pás"
          aria-label="Města, kde se konají tábory"
          className="order-1 -mx-4 flex snap-x snap-mandatory scroll-px-4 gap-3 overflow-x-auto overscroll-x-contain px-4 [-ms-overflow-style:none] [scrollbar-width:none] md:gap-4 lg:mx-0 lg:scroll-px-0 lg:px-0 [&::-webkit-scrollbar]:hidden"
        >
          {places.map((place) => (
            <CitySlide key={place.key} place={place} label={label(place)} active={place.key === current.key} many={many} onPick={() => goTo(place.key)} />
          ))}
        </div>

        {/* mapa všech měst */}
        {mapPins.length > 0 ? (
          <div className="order-3 lg:order-2">
            <div ref={mapBoxRef} className="relative isolate h-[260px] scroll-mt-28 overflow-hidden rounded-[26px] bg-[#F4F1FA] md:h-[340px] md:rounded-[34px] lg:h-[440px]">
              <CampMap
                pins={mapPins}
                activeKey={hasPin ? current.key : null}
                mode={mode}
                reduced={reduced}
                recenter={recenter}
                onPick={(key) => {
                  goTo(key);
                  setMode('place');
                  setRecenter((value) => value + 1);
                }}
              />
              {mapPins.length > 1 ? (
                <button
                  type="button"
                  onClick={() => {
                    setMode('all');
                    setRecenter((value) => value + 1);
                  }}
                  className={`absolute right-3 top-3 z-[500] inline-flex h-10 items-center rounded-full bg-brand-ink px-4 text-[13px] font-extrabold text-white shadow-[0_10px_24px_rgba(23,18,32,0.3)] transition-transform duration-200 active:scale-[0.97] ${FOCUS}`}
                >
                  Všechna města
                </button>
              ) : null}
              <AnimatePresence initial={false}>
                {mode === 'all' && hasPin ? (
                  <motion.button
                    key="skola"
                    type="button"
                    onClick={showSchool}
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.2, ease: EASE }}
                    className={`absolute bottom-3 left-3 z-[500] inline-flex h-10 items-center rounded-full bg-brand-ink px-4 text-[13px] font-extrabold text-white shadow-[0_10px_24px_rgba(23,18,32,0.3)] ${FOCUS}`}
                  >
                    Ukázat školu
                  </motion.button>
                ) : null}
                {mode === 'place' && hasPin ? (
                  <motion.a
                    key={current.key}
                    href={mapHref}
                    target="_blank"
                    rel="noreferrer"
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.2, ease: EASE }}
                    className={`group absolute bottom-9 left-3 z-[500] inline-flex max-w-[calc(100%-1.5rem)] items-center gap-1.5 rounded-[18px] bg-brand-ink px-3.5 py-2 text-[13px] font-extrabold leading-[1.25] text-white shadow-[0_10px_24px_rgba(23,18,32,0.3)] min-[641px]:bottom-3 ${FOCUS}`}
                  >
                    {/* Na telefonu stojí adresa nad řádkem s autory mapy, jinak by ho zakryla. */}
                    <span>{address}</span>
                    <ArrowUpRight size={14} aria-hidden className="shrink-0 transition-transform duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
                    <span className="sr-only">, otevřít v mapách</span>
                  </motion.a>
                ) : null}
              </AnimatePresence>
            </div>
            {/* Telefon: chystaná města mají na mapě jen jméno, proto to říká věta. Od 641 px to nese štítek. */}
            {plannedNames.length > 0 ? (
              <p className="mt-4 text-[15px] font-medium leading-6 text-white/75 min-[641px]:hidden">
                {`Připravujeme: ${plannedNames.length > 1 ? `${plannedNames.slice(0, -1).join(', ')} a\u00a0${plannedNames[plannedNames.length - 1]}` : plannedNames[0]}.`}
              </p>
            ) : null}
          </div>
        ) : null}

        {/* turnusy vybraného města */}
        <div className={`order-2 lg:order-3 ${mapPins.length > 0 ? 'lg:col-span-2' : ''}`}>
          {/* Okraj navíc je místo pro stín tlačítka — obal s plynulou výškou by ho jinak uřízl.
              Nové město se jen rozsvítí (blok se s klíčem vymění hned). Čekat na odchod starého přes
              AnimatePresence mode="wait" nejde: při rychlém listování městy se odchod zasekl a pod kartou
              jednoho města zůstaly viset termíny jiného. */}
          <div className="-mx-4 -mb-10">
            <AutoHeight>
              <motion.div key={current.key} initial={{ opacity: 0, y: reduced ? 0 : 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.22, ease: EASE }} className="px-4 pb-10 md:px-7">
                <ul className="divide-y divide-white/10" aria-label={`Turnusy, ${label(current)}`}>
                  {turnusy.map((product, i) => (
                    <TurnusRow key={product.id} product={product} order={i + 1} alone={turnusy.length === 1} />
                  ))}
                </ul>
                {/* co platí pro všechny turnusy města */}
                {dailyTime || age || group ? (
                  <dl className="grid grid-cols-2 gap-x-10 gap-y-4 border-t border-white/10 pt-6 sm:grid-cols-3 md:pt-7">
                    {dailyTime ? <Fact label="Kdy" value={dailyTime} wide /> : null}
                    {age ? <Fact label="Věk" value={age} /> : null}
                    {group ? <Fact label="Skupina" value={group} /> : null}
                  </dl>
                ) : null}
              </motion.div>
            </AutoHeight>
          </div>
        </div>

        {/* podrobnosti vybraného města — zůstávají na místě (vybraná záložka vydrží i po přepnutí města),
            jen se v nich vymění obsah. */}
        <div className={`order-4 ${mapPins.length > 0 ? 'lg:col-span-2' : ''} md:px-3`}>
          <PlaceInfo product={lead} coaches={coachesForIds(lead.coachIds ?? [])} />
        </div>
      </div>
    </div>
  );
}

/** Obrys nabídky, dokud se turnusy načítají — stejný tvar, ať stránka po načtení neposkočí. */
export function CampPlaceSkeleton() {
  return (
    <div aria-hidden>
      <div className="mt-8 grid gap-x-4 gap-y-9 md:mt-12 md:gap-y-12 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <div className="order-1 h-[250px] animate-pulse rounded-[26px] bg-white/[0.07] md:h-[340px] md:rounded-[34px] lg:h-[440px]" />
        <div className="order-3 h-[260px] animate-pulse rounded-[26px] bg-white/[0.05] md:h-[340px] md:rounded-[34px] lg:order-2 lg:h-[440px]" />
        <div className="order-2 md:px-3 lg:order-3 lg:col-span-2">
          <div className="h-10 w-72 max-w-full animate-pulse rounded-xl bg-white/[0.07]" />
          <div className="mt-3 h-5 w-32 animate-pulse rounded-lg bg-white/[0.05]" />
          <div className="mt-10 h-14 w-full animate-pulse rounded-full bg-white/[0.05] md:w-72" />
        </div>
      </div>
    </div>
  );
}
