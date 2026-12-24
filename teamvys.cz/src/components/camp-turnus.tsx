'use client';

import { AnimatePresence, motion } from 'framer-motion';
import {
  Apple,
  ArrowRight,
  ArrowUpRight,
  Backpack,
  Check,
  Dumbbell,
  Footprints,
  GlassWater,
  IdCard,
  Mountain,
  Pill,
  Shirt,
  Sun,
  Utensils,
  type LucideIcon,
} from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import type { ParentProduct } from '@/lib/portal-content';
import { usePublicCoaches, type PublicCoachSummary } from '@/lib/use-public-coaches';

/**
 * Nabídka táborů na stránce Tábory. Jedno místo (město + škola) = jedna „scéna":
 * fotka města s velkým jménem, mapka se školou, pod tím termíny s cenou a tlačítkem
 * a čtyři záložky s podrobnostmi. Když je míst víc, nad scénou se objeví jména měst
 * a scéna se mezi nimi přepíná — stránka se tím s každým dalším městem neprodlužuje.
 *
 * Všechno leží přímo na tmavé stránce, bez světlé karty kolem (David 24. 12. 2026).
 * Fotky z táborů sem nepatří — scénu vede město.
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

/** Obal, který výšku obsahu nepřeskočí, ale dojede k ní (přepnutí záložky, jiné město). */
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

/* ---------- mapka ---------- */

const TILE = 256;
const TILE_SOURCES = [
  // Standardní OSM jako jediné popisuje česká města česky.
  (z: number, x: number, y: number) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
  // Záloha, když OSM prohlížeč odmítne (viz sonda níž).
  (z: number, x: number, y: number) => `https://a.tile.openstreetmap.fr/osmfr/${z}/${x}/${y}.png`,
  (z: number, x: number, y: number) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}`,
];

/**
 * Výřez mapy složený přímo z dlaždic — bez knihovny, nejde posouvat ani přibližovat,
 * takže na telefonu nechytá posun stránky. Bod (škola) sedí vždy na stejném místě výřezu.
 * Dlaždice jsou přebarvené do tmava, ať mapa na tmavé stránce nesvítí.
 */
function PlaceMap({ lat, lng, venue, zoom = 15 }: { lat: number; lng: number; venue: string; zoom?: number }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [source, setSource] = useState(0);
  const errors = useRef(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setVisible(true);
        observer.disconnect();
      },
      { rootMargin: '400px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Prohlížeč, který neposílá hlavičku Referer (rozšíření na soukromí), dostane od OSM
  // obrázek „Access blocked" s HTTP 200, takže chyba obrázku nenastane. Zablokovaná
  // odpověď nese `cache-control: no-cache`, pravá dlaždice `max-age`.
  useEffect(() => {
    if (!visible) return undefined;
    let cancelled = false;
    fetch('https://tile.openstreetmap.org/6/34/21.png', { referrerPolicy: 'strict-origin-when-cross-origin' })
      .then((response) => {
        if (cancelled) return;
        if (!response.ok || /no-cache/i.test(response.headers.get('cache-control') ?? '')) setSource((current) => Math.max(current, 1));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [visible]);

  const scale = 2 ** zoom;
  const xf = ((lng + 180) / 360) * scale;
  const rad = (lat * Math.PI) / 180;
  const yf = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * scale;
  const tx = Math.floor(xf);
  const ty = Math.floor(yf);
  const offsetX = (xf - tx) * TILE;
  const offsetY = (yf - ty) * TILE;
  const url = TILE_SOURCES[source];

  // 5 × 3 dlaždice kolem bodu pokryjí výřez do šířky 760 a výšky 400 px.
  const tiles = [];
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      tiles.push({ dx, dy });
    }
  }

  return (
    <div ref={ref} className="absolute inset-0 overflow-hidden bg-[#15121f]">
      {/* Bod sedí v 50 % šířky a 58 % výšky — nad ním je místo pro štítek školy. */}
      <div className="absolute left-1/2 top-[58%] [filter:invert(1)_hue-rotate(205deg)_saturate(0.55)_brightness(0.82)_contrast(0.92)]" aria-hidden>
        {visible
          ? tiles.map(({ dx, dy }) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={`${source}-${dx}-${dy}`}
                src={url(zoom, tx + dx, ty + dy)}
                alt=""
                width={TILE}
                height={TILE}
                decoding="async"
                draggable={false}
                referrerPolicy="strict-origin-when-cross-origin"
                onError={() => {
                  errors.current += 1;
                  if (errors.current >= 3) {
                    errors.current = 0;
                    setSource((current) => Math.min(TILE_SOURCES.length - 1, current + 1));
                  }
                }}
                className="absolute max-w-none select-none"
                style={{ left: dx * TILE - offsetX, top: dy * TILE - offsetY, width: TILE, height: TILE }}
              />
            ))
          : null}
      </div>

      {/* světlo kolem školy, ať je bod vidět na první pohled */}
      <div aria-hidden className="pointer-events-none absolute left-1/2 top-[58%] h-40 w-40 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[radial-gradient(circle,rgba(241,43,179,0.38)_0%,rgba(139,29,255,0.18)_45%,transparent_70%)]" />

      {/* štítek školy se špičkou přesně na místě */}
      <div className="pointer-events-none absolute left-1/2 top-[58%] -translate-x-1/2 -translate-y-full pb-[9px]">
        <div className="relative flex w-max max-w-[210px] items-center gap-2 rounded-[16px] bg-white py-[5px] pl-[5px] pr-3 text-[13px] font-extrabold leading-[1.2] text-brand-ink shadow-[0_10px_26px_rgba(0,0,0,0.45)]">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/vys-logo-pin.webp" alt="" width={26} height={26} className="h-[26px] w-[26px] shrink-0 object-contain" />
          {venue}
          <span aria-hidden className="absolute -bottom-[5px] left-1/2 -z-10 h-3 w-3 -translate-x-1/2 rotate-45 rounded-[3px] bg-white" />
        </div>
      </div>

      <a
        href="https://www.openstreetmap.org/copyright"
        target="_blank"
        rel="noreferrer"
        className={`absolute right-2 top-2 z-10 rounded bg-black/45 px-1.5 py-1 text-[11px] font-semibold leading-none text-white/85 hover:text-white ${FOCUS}`}
      >
        © OpenStreetMap
      </a>
    </div>
  );
}

/* ---------- termín ---------- */

function TurnusRow({ product, alone }: { product: ParentProduct; alone: boolean }) {
  const range = parseRange(product.primaryMeta);
  const perDay = range && product.price > 0 ? Math.round(product.price / range.days) : null;
  const spots = spotsLeft(product.capacityCurrent, product.capacityTotal);
  const full = spots?.tone === 'full';
  const big = `whitespace-nowrap text-[1.75rem] font-black leading-none tracking-tight md:text-[2.5rem] ${full ? 'text-white/60' : 'text-white'}`;

  return (
    // Víc termínů pod sebou: sloupec s tlačítkem má pevnou šířku, ať ceny stojí přesně pod sebou.
    <li className={`grid gap-x-10 gap-y-4 py-7 first:pt-0 md:items-center md:py-8 ${alone ? 'md:grid-cols-[minmax(0,1fr)_auto_auto]' : 'md:grid-cols-[minmax(0,1fr)_auto_11.5rem]'}`}>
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
          {alone ? 'Přihlásit dítě v aplikaci' : 'Přihlásit dítě'}
          <ArrowRight size={18} className="transition-transform duration-200 group-hover:translate-x-0.5" />
        </Link>
      )}
    </li>
  );
}

/* ---------- podrobnosti v záložkách ---------- */

// Položky „V ceně" a „Co s sebou" píše správce volným textem — obrázek se hledá podle slova v nich.
const ITEM_ICONS: Array<[RegExp, LucideIcon]> = [
  [/obed|jidl|strav/, Utensils],
  [/svacin/, Apple],
  [/pitn|piti|lahev|lahve/, GlassWater],
  [/vylet/, Mountain],
  [/trenink|trener|hry/, Dumbbell],
  [/boty|obuv/, Footprints],
  [/tricko|tricka|obleceni/, Shirt],
  [/ksilt|krem|opalov/, Sun],
  [/kartic|pojistov/, IdCard],
  [/lek/, Pill],
  [/batoh/, Backpack],
];

function itemIcon(text: string): LucideIcon {
  const plain = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return ITEM_ICONS.find(([pattern]) => pattern.test(plain))?.[1] ?? Check;
}

function IconList({ items }: { items: string[] }) {
  return (
    <ul className="grid gap-x-10 gap-y-5 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((item) => {
        const Icon = itemIcon(item);
        return (
          <li key={item} className="flex items-start gap-3.5 text-base font-semibold leading-6 text-white md:text-[17px] md:leading-7">
            <Icon size={24} strokeWidth={2} className="mt-0.5 shrink-0 text-[#C084FC]" />
            {item}
          </li>
        );
      })}
    </ul>
  );
}

// Platí pro každý tábor: jsou to výchozí dokumenty klubu pro typ Tábor.
const SIGNUP_STEPS = [
  { title: 'Přihláška', text: 'V aplikaci vybereš turnus a podepíšeš přihlášku. Údaje dítěte jsou předvyplněné.' },
  { title: 'Platba', text: 'Zaplatíš kartou přímo v aplikaci.' },
  { title: 'Dokumenty', text: 'Po zaplacení doplníš zdravotní dotazník a prohlášení k odchodu dítěte a lékům. Pak se ti ukáže vstupenka s QR kódem.' },
];

// Tyhle údaje z adminu už scéna ukazuje jinde (termín, čas, věk, skupina) nebo je říká záložka „Jak se přihlásit".
const SHOWN_ELSEWHERE = new Set(['termin', 'cas', 'vek', 'kapacita', 'dokumenty', 'cena', 'misto']);

type InfoTab = { id: string; label: string; body: ReactNode };

function PlaceInfo({ product, coaches }: { product: ParentProduct; coaches: PublicCoachSummary[] }) {
  const uid = useId();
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
    ...(included.length > 0 ? [{ id: 'cena', label: 'V ceně', body: <IconList items={included} /> }] : []),
    ...(bring.length > 0 ? [{ id: 'sebou', label: 'Co s sebou', body: <IconList items={bring} /> }] : []),
    {
      id: 'prihlaska',
      label: 'Jak se přihlásit',
      body: (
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

      <AutoHeight>
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={current.id}
            role="tabpanel"
            id={`${uid}-panel`}
            aria-labelledby={`${uid}-tab-${current.id}`}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease: EASE }}
            className="pb-1 pt-7 md:pt-9"
          >
            {current.body}
          </motion.div>
        </AnimatePresence>
      </AutoHeight>
    </div>
  );
}

/* ---------- scéna jednoho místa ---------- */

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-[13px] font-bold leading-5 text-white/70">{label}</dt>
      <dd className="mt-0.5 text-base font-black leading-6 text-white md:text-[17px]">{value}</dd>
    </div>
  );
}

function PlaceStage({ place }: { place: CampPlace }) {
  const { coachesForIds } = usePublicCoaches();
  const { lead, turnusy } = place;
  const visual = cityVisual(lead.city);
  const hasPoint = typeof lead.latitude === 'number' && typeof lead.longitude === 'number';
  const address = lead.mapQuery && /\d/.test(lead.mapQuery) ? lead.mapQuery : `${lead.venue}, ${lead.city}`;
  const mapHref = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(lead.mapQuery || `${lead.venue} ${lead.city}`)}`;

  // Denní čas („Pondělí až pátek, 8:00–16:00"). Starší tábory mají v tom poli jen popisek bez času.
  const dailyTime = /\d{1,2}[:.]\d{2}/.test(lead.secondaryMeta ?? '') ? lead.secondaryMeta.replace(/(\d)\s*[–-]\s*(\d)/g, '$1\u2060–\u2060$2') : null;
  const age = lead.ageFrom && lead.ageTo ? `${lead.ageFrom}–${lead.ageTo}\u00a0let` : null;
  const group = lead.capacityTotal > 0 ? `nejvýš ${lead.capacityTotal}\u00a0dětí` : null;

  return (
    <article aria-label={`Tábor ${lead.city}, ${lead.venue}`}>
      {/* město a mapa */}
      <div className={`relative isolate grid gap-3 md:gap-4 ${hasPoint ? 'md:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]' : ''}`}>
        {/* barva fotky se rozlije do tmy kolem */}
        {visual ? (
          <div aria-hidden className="pointer-events-none absolute -inset-x-6 -inset-y-10 -z-10 opacity-45 blur-3xl md:-inset-x-10">
            <Image src={visual.photo} alt="" fill sizes="400px" className="object-cover" />
          </div>
        ) : null}

        <div className={`relative h-[240px] overflow-hidden rounded-[26px] md:h-[380px] md:rounded-[34px] ${visual ? 'bg-[#1c2a55]' : 'bg-[radial-gradient(ellipse_at_top_left,#a855f7_0%,#7c3aed_45%,#3b1687_100%)]'}`}>
          {visual ? <Image src={visual.photo} alt={visual.alt} fill sizes="(max-width: 767px) 100vw, 760px" className="object-cover" style={{ objectPosition: visual.focus ?? 'center' }} /> : null}
          <div aria-hidden className="absolute inset-0 bg-gradient-to-t from-[#0B0B10]/90 via-[#0B0B10]/20 to-transparent" />
          <div className="absolute inset-x-5 bottom-5 md:inset-x-9 md:bottom-8">
            <h3 className="text-balance text-[2.75rem] font-black leading-[0.92] tracking-[-0.035em] text-white md:text-[5rem]">{lead.city}</h3>
            <p className="mt-2 text-base font-bold text-white/85 md:mt-3 md:text-xl">{lead.venue}</p>
          </div>
          {visual ? (
            <a
              href={visual.creditUrl}
              target="_blank"
              rel="noreferrer"
              className={`absolute right-3 top-3 rounded bg-black/40 px-1.5 py-1 text-[11px] font-semibold leading-none text-white/85 hover:text-white ${FOCUS}`}
            >
              {visual.credit}
            </a>
          ) : null}
        </div>

        {hasPoint ? (
          <div className="relative h-[180px] overflow-hidden rounded-[26px] md:h-[380px] md:rounded-[34px]">
            <PlaceMap lat={lead.latitude as number} lng={lead.longitude as number} venue={lead.venue} />
            <a
              href={mapHref}
              target="_blank"
              rel="noreferrer"
              className={`group absolute bottom-3 left-3 z-10 inline-flex max-w-[calc(100%-1.5rem)] items-center gap-1.5 rounded-[18px] bg-white px-3.5 py-2 text-[13px] font-extrabold leading-[1.25] text-brand-ink shadow-[0_10px_26px_rgba(0,0,0,0.45)] ${FOCUS}`}
            >
              <span>{address}</span>
              <ArrowUpRight size={14} className="shrink-0 transition-transform duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
              <span className="sr-only">, otevřít v mapách</span>
            </a>
          </div>
        ) : null}
      </div>

      <div className="px-1 pt-9 md:px-3 md:pt-12">
        {/* termíny */}
        <ul className="divide-y divide-white/10">
          {turnusy.map((product) => (
            <TurnusRow key={product.id} product={product} alone={turnusy.length === 1} />
          ))}
        </ul>

        {/* co platí pro všechny termíny */}
        {dailyTime || age || group ? (
          <dl className="grid gap-x-10 gap-y-4 border-t border-white/10 py-6 sm:grid-cols-3 md:py-7">
            {dailyTime ? <Fact label="Kdy" value={dailyTime} /> : null}
            {age ? <Fact label="Věk" value={age} /> : null}
            {group ? <Fact label="Skupina" value={group} /> : null}
          </dl>
        ) : null}

        <PlaceInfo product={lead} coaches={coachesForIds(lead.coachIds ?? [])} />
      </div>
    </article>
  );
}

/* ---------- výběr města a scéna ---------- */

export function CampPlaces({ places }: { places: CampPlace[] }) {
  const uid = useId();
  const [picked, setPicked] = useState<string | null>(null);

  // Odkaz z reklamy nebo ze stránky města může rovnou otevřít své město: /tabory?mesto=olomouc
  useEffect(() => {
    const wanted = slug(new URLSearchParams(window.location.search).get('mesto') ?? '');
    if (wanted) setPicked(wanted);
  }, []);

  const current = places.find((place) => place.key === picked) ?? places.find((place) => picked && slug(place.lead.city).startsWith(picked)) ?? places[0];
  if (!current) return null;

  // Dvě místa ve stejném městě se v nabídce rozliší školou.
  const label = (place: CampPlace) => (places.filter((other) => slug(other.lead.city) === slug(place.lead.city)).length > 1 ? `${place.lead.city}, ${place.lead.venue}` : place.lead.city);

  // Pod jménem města je hned vidět, kdy tábor je — rodič nemusí proklikat všechna města.
  const when = (place: CampPlace) => {
    const open = place.turnusy.filter((product) => !(product.capacityTotal > 0 && product.capacityCurrent >= product.capacityTotal));
    if (open.length === 0) return 'Obsazeno';
    if (place.turnusy.length === 1) return shortRangeLabel(place.turnusy[0].primaryMeta);
    return `${place.turnusy.length}\u00a0${place.turnusy.length < 5 ? 'termíny' : 'termínů'}`;
  };

  return (
    <div>
      {places.length > 1 ? (
        <div role="tablist" aria-label="Město tábora" className="mb-9 grid grid-cols-2 gap-x-6 gap-y-2 sm:flex sm:flex-wrap sm:gap-x-10 md:mb-12 md:gap-x-12">
          {places.map((place) => {
            const selected = place.key === current.key;
            return (
              <button
                key={place.key}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`${uid}-scena`}
                onClick={() => setPicked(place.key)}
                className={`group relative rounded-md pb-3.5 pt-1 text-left ${FOCUS}`}
              >
                <span className={`block text-xl font-black leading-tight tracking-tight transition-colors duration-200 md:text-[1.75rem] ${selected ? 'text-white' : 'text-white/70 group-hover:text-white'}`}>{label(place)}</span>
                <span className={`mt-1 block text-[13px] font-bold leading-5 transition-colors duration-200 md:text-[15px] ${selected ? 'text-white/85' : 'text-white/70'}`}>{when(place)}</span>
                {selected ? <motion.span layoutId={`${uid}-mesto`} className="absolute inset-x-0 bottom-0 h-1 rounded-full bg-gradient-to-r from-[#C084FC] via-[#F12BB3] to-[#FFB21A]" transition={{ duration: 0.25, ease: EASE }} /> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div id={`${uid}-scena`} role={places.length > 1 ? 'tabpanel' : undefined}>
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={current.key} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease: EASE }}>
            <PlaceStage place={current} />
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}

/** Obrys scény, dokud se turnusy načítají — stejný tvar, ať stránka po načtení neposkočí. */
export function CampPlaceSkeleton() {
  return (
    <div aria-hidden>
      <div className="grid gap-3 md:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] md:gap-4">
        <div className="h-[240px] animate-pulse rounded-[26px] bg-white/[0.07] md:h-[380px] md:rounded-[34px]" />
        <div className="h-[180px] animate-pulse rounded-[26px] bg-white/[0.05] md:h-[380px] md:rounded-[34px]" />
      </div>
      <div className="px-1 pt-9 md:px-3 md:pt-12">
        <div className="h-10 w-72 max-w-full animate-pulse rounded-xl bg-white/[0.07]" />
        <div className="mt-3 h-5 w-32 animate-pulse rounded-lg bg-white/[0.05]" />
        <div className="mt-10 h-14 w-full animate-pulse rounded-full bg-white/[0.05] md:w-72" />
      </div>
    </div>
  );
}
