'use client';

import { AnimatePresence, motion } from 'framer-motion';
import { ArrowRight, ArrowUpRight, Check, ChevronDown } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';

import type { ParentProduct } from '@/lib/portal-content';
import { usePublicCoaches, type PublicCoachSummary } from '@/lib/use-public-coaches';

/**
 * Karta tábora na stránce Tábory. Jedna karta = jedno místo (město + škola);
 * nahoře fotka města a mapka, pod tím termíny s cenou a tlačítkem. Víc turnusů
 * na stejném místě jsou řádky pod sebou, další město je další karta.
 *
 * Fotky z táborů sem nepatří (David 23. 12. 2026) — kartu vede město.
 */

const EASE = [0.22, 1, 0.36, 1] as const;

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

// Nové město: fotka do `public/mesta/`, řádek sem a do `zdroje-fotek-mest.md`. Bez fotky karta ukáže jméno města na barevné ploše.
const CITY_VISUALS: Record<string, CityVisual> = {
  prostejov: {
    photo: '/mesta/prostejov.jpg',
    alt: 'Věž prostějovské radnice proti modré obloze',
    credit: 'Foto: Teriii14, CC BY-SA 4.0, oříznuto',
    creditUrl: 'https://commons.wikimedia.org/wiki/File:Prost%C4%9Bjov_-_radnice.jpg',
    focus: 'center 65%',
  },
};

function slug(value: string) {
  return value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
}

/* ---------- termín, cena, místa ---------- */

type Range = { from: Date; to: Date; days: number };

/** „26. 7. – 30. 7. 2027" → data a počet dní. Jiný zápis vrátí null a karta ukáže text tak, jak je v adminu. */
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
    <div ref={ref} className="absolute inset-0 overflow-hidden bg-[#EEE9F6]">
      {/* Bod sedí v 50 % šířky a 62 % výšky — nad ním je místo pro štítek školy. */}
      <div className="absolute left-1/2 top-[62%] [filter:saturate(0.6)_contrast(0.97)_brightness(1.03)]" aria-hidden>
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

      {/* štítek školy se špičkou přesně na místě */}
      <div className="pointer-events-none absolute left-1/2 top-[62%] -translate-x-1/2 -translate-y-full pb-[9px]">
        <div className="relative flex w-max max-w-[210px] items-center gap-2 rounded-[16px] bg-white py-[5px] pl-[5px] pr-3 text-[13px] font-extrabold leading-[1.2] text-brand-ink shadow-[0_8px_22px_rgba(23,18,32,0.2),0_0_0_1px_rgba(23,18,32,0.06)]">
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
        className="absolute right-2 top-2 z-10 rounded bg-white/85 px-1.5 py-1 text-[11px] font-semibold leading-none text-brand-ink/80 hover:text-brand-ink"
      >
        © OpenStreetMap
      </a>
    </div>
  );
}

/* ---------- karta místa ---------- */

const LABEL = 'text-[13px] font-bold leading-5 text-brand-ink-soft';

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className={LABEL}>{label}</dt>
      <dd className="mt-0.5 text-base font-black leading-6 text-brand-ink">{value}</dd>
    </div>
  );
}

function TurnusRow({ product, alone, compact }: { product: ParentProduct; alone: boolean; compact: boolean }) {
  const range = parseRange(product.primaryMeta);
  const perDay = range && product.price > 0 ? Math.round(product.price / range.days) : null;
  const spots = spotsLeft(product.capacityCurrent, product.capacityTotal);
  const full = spots?.tone === 'full';
  const big = compact ? 'md:text-[2.25rem] xl:text-[2rem]' : 'md:text-[2.25rem]';
  const wide = compact ? 'xl:col-span-2' : '';

  return (
    <li className={`grid gap-x-8 gap-y-4 py-6 first:pt-0 md:py-7 md:grid-cols-[minmax(0,1fr)_auto_auto] md:items-center ${compact ? 'xl:grid-cols-[minmax(0,1fr)_auto] xl:items-start' : ''}`}>
      <div>
        <p className={`whitespace-nowrap text-[1.75rem] font-black leading-none tracking-tight text-brand-ink ${big}`}>{rangeLabel(product.primaryMeta)}</p>
        {spots && !full ? (
          <p className={`mt-2.5 text-[15px] font-bold leading-5 ${spots.tone === 'warm' ? 'text-brand-pink-deep' : 'text-brand-ink-soft'}`}>{spots.text}</p>
        ) : null}
      </div>

      <div className="flex items-baseline gap-3 md:block md:text-right">
        <p className={`whitespace-nowrap text-[1.75rem] font-black leading-none tracking-tight text-brand-ink ${big}`}>{nbsp(product.priceLabel)}</p>
        {perDay ? <p className="whitespace-nowrap text-[15px] font-bold leading-5 text-brand-ink-soft md:mt-2.5">{`${perDay.toLocaleString('cs-CZ')}\u00a0Kč na\u00a0den`}</p> : null}
      </div>

      {full ? (
        <span className={`inline-flex h-14 items-center justify-center rounded-full bg-brand-ink/[0.06] px-7 text-[15px] font-black text-brand-ink-soft ${wide}`}>Obsazeno</span>
      ) : (
        <Link
          href="/aplikace"
          aria-label={`Přihlásit dítě na tábor ${product.city}, ${rangeLabel(product.primaryMeta)}`}
          className={`group inline-flex h-14 items-center justify-center gap-2 whitespace-nowrap rounded-full bg-gradient-brand px-7 text-[15px] font-black text-white shadow-brand-soft transition-transform duration-200 hover:-translate-y-0.5 ${wide}`}
        >
          {alone ? 'Přihlásit dítě v aplikaci' : 'Přihlásit dítě'}
          <ArrowRight size={18} className="transition-transform duration-200 group-hover:translate-x-0.5" />
        </Link>
      )}
    </li>
  );
}

function CheckList({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <h4 className="text-base font-black text-brand-ink">{title}</h4>
      <ul className="mt-3 grid gap-2.5">
        {items.map((item) => (
          <li key={item} className="flex items-start gap-2.5 text-[15px] font-semibold leading-6 text-brand-ink">
            <Check size={17} strokeWidth={3} className="mt-[3px] shrink-0 text-brand-purple" />
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}

// Tyhle údaje z adminu už karta ukazuje jinde (termín, čas, věk, skupina) nebo je říká vlastní větou (dokumenty).
const SHOWN_ELSEWHERE = new Set(['termin', 'cas', 'vek', 'kapacita', 'dokumenty', 'cena', 'misto']);

function PlaceDetails({ product, coaches, compact }: { product: ParentProduct; coaches: PublicCoachSummary[]; compact: boolean }) {
  const included = (product.includedItems ?? []).filter(Boolean);
  const bring = (product.bringItems ?? []).filter(Boolean);
  const focus = product.trainingFocus.filter(Boolean).slice(0, 5);
  const extra = (product.importantInfo ?? []).filter((item) => item.label && item.value && !SHOWN_ELSEWHERE.has(slug(item.label)));

  return (
    <div className="pb-2 pt-6">
      {product.description ? <p className="max-w-3xl text-base font-semibold leading-7 text-brand-ink">{product.description}</p> : null}

      <div className={`mt-8 grid gap-x-10 gap-y-9 md:grid-cols-3 ${compact ? 'xl:grid-cols-1' : ''}`}>
        {included.length > 0 ? <CheckList title="V ceně" items={included} /> : null}
        {bring.length > 0 ? <CheckList title="Co s sebou" items={bring} /> : null}
        <div>
          <h4 className="text-base font-black text-brand-ink">Přihláška a dokumenty</h4>
          <p className="mt-3 text-[15px] font-semibold leading-6 text-brand-ink">
            Všechno vyřídíš v aplikaci. Před platbou podepíšeš jen přihlášku, údaje dítěte jsou předvyplněné. Zdravotní dotazník a prohlášení k odchodu dítěte doplníš po zaplacení.
          </p>
          {focus.length > 0 ? (
            <>
              <h4 className="mt-7 text-base font-black text-brand-ink">Na co se zaměříme</h4>
              <p className="mt-3 text-[15px] font-semibold leading-6 text-brand-ink">{focus.join(', ')}</p>
            </>
          ) : null}
          {coaches.length > 0 ? (
            <>
              <h4 className="mt-7 text-base font-black text-brand-ink">Trenéři tábora</h4>
              <p className="mt-3 text-[15px] font-semibold leading-6 text-brand-ink">{coaches.map((coach) => coach.name).join(', ')}</p>
            </>
          ) : null}
          {extra.map((item) => (
            <div key={item.label}>
              <h4 className="mt-7 text-base font-black text-brand-ink">{item.label}</h4>
              <p className="mt-3 text-[15px] font-semibold leading-6 text-brand-ink">{item.value}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function CampPlaceCard({ place, compact = false }: { place: CampPlace; compact?: boolean }) {
  const { coachesForIds } = usePublicCoaches();
  const [open, setOpen] = useState(false);
  const { lead, turnusy } = place;
  const visual = CITY_VISUALS[slug(lead.city)];
  const hasPoint = typeof lead.latitude === 'number' && typeof lead.longitude === 'number';
  const address = lead.mapQuery && /\d/.test(lead.mapQuery) ? lead.mapQuery : `${lead.venue}, ${lead.city}`;
  const mapHref = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(lead.mapQuery || `${lead.venue} ${lead.city}`)}`;

  // Denní čas („Pondělí až pátek, 8:00–16:00"). Starší tábory mají v tom poli jen popisek bez času.
  const dailyTime = /\d{1,2}[:.]\d{2}/.test(lead.secondaryMeta ?? '') ? lead.secondaryMeta.replace(/(\d)\s*[–-]\s*(\d)/g, '$1\u2060–\u2060$2') : null;
  const age = lead.ageFrom && lead.ageTo ? `${lead.ageFrom}–${lead.ageTo}\u00a0let` : null;
  const group = lead.capacityTotal > 0 ? `nejvýš ${lead.capacityTotal}\u00a0dětí` : null;
  const panelId = `tabor-${place.key}`;
  const mediaHeight = compact ? 'md:h-[300px] xl:h-[230px]' : 'md:h-[300px]';

  return (
    <article aria-label={lead.title || `Tábor ${lead.city}`} className="rounded-[28px] bg-brand-paper p-2.5 text-brand-ink shadow-[0_40px_90px_-30px_rgba(0,0,0,0.7)] md:rounded-[34px] md:p-3">
      {/* město a mapa */}
      <div className={`grid gap-2.5 md:gap-3 ${hasPoint ? `md:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] ${compact ? 'xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]' : ''}` : ''}`}>
        <div className={`relative h-[210px] overflow-hidden rounded-[20px] md:rounded-[24px] ${mediaHeight} ${visual ? 'bg-[#2f6fc9]' : 'bg-[radial-gradient(ellipse_at_top_left,#a855f7_0%,#7c3aed_45%,#5b21b6_100%)]'}`}>
          {visual ? (
            <Image src={visual.photo} alt={visual.alt} fill sizes="(max-width: 767px) 100vw, 700px" className="object-cover" style={{ objectPosition: visual.focus ?? 'center' }} />
          ) : null}
          <div aria-hidden className="absolute inset-0 bg-gradient-to-t from-black/55 via-black/10 to-transparent" />
          <div className={`absolute inset-x-5 bottom-5 md:inset-x-7 md:bottom-6 ${compact ? 'xl:inset-x-5 xl:bottom-5' : ''}`}>
            <h3 className={`text-balance text-[2.5rem] font-black leading-[0.95] tracking-[-0.03em] text-white md:text-[4rem] ${compact ? 'xl:text-[2.25rem]' : ''}`}>{lead.city}</h3>
            <p className={`mt-2 text-base font-bold text-white/90 md:text-lg ${compact ? 'xl:mt-1.5 xl:text-base' : ''}`}>{lead.venue}</p>
          </div>
          {visual ? (
            <a
              href={visual.creditUrl}
              target="_blank"
              rel="noreferrer"
              className="absolute right-3 top-3 rounded bg-black/35 px-1.5 py-1 text-[11px] font-semibold leading-none text-white/90 hover:text-white"
            >
              {visual.credit}
            </a>
          ) : null}
        </div>

        {hasPoint ? (
          <div className={`relative h-[170px] overflow-hidden rounded-[20px] md:rounded-[24px] ${mediaHeight}`}>
            <PlaceMap lat={lead.latitude as number} lng={lead.longitude as number} venue={lead.venue} />
            <a
              href={mapHref}
              target="_blank"
              rel="noreferrer"
              className="group absolute bottom-2.5 left-2.5 z-10 inline-flex max-w-[calc(100%-1.25rem)] items-center gap-1.5 rounded-[18px] bg-brand-ink px-3.5 py-2 text-[13px] font-extrabold leading-[1.25] text-white shadow-[0_8px_20px_rgba(23,18,32,0.3)]"
            >
              <span>{address}</span>
              <ArrowUpRight size={14} className="shrink-0 transition-transform duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
              <span className="sr-only">, otevřít v mapách</span>
            </a>
          </div>
        ) : null}
      </div>

      <div className="px-3.5 pb-3 pt-7 md:px-6 md:pb-4 md:pt-9">
        {/* termíny */}
        <ul className="divide-y divide-brand-ink/10">
          {turnusy.map((product) => (
            <TurnusRow key={product.id} product={product} alone={turnusy.length === 1} compact={compact} />
          ))}
        </ul>

        {/* co platí pro všechny termíny */}
        {dailyTime || age || group ? (
          <dl className={`grid gap-x-10 gap-y-4 border-t border-brand-ink/10 py-6 md:py-7 sm:grid-cols-3 ${compact ? 'xl:gap-x-6' : ''}`}>
            {dailyTime ? <Fact label="Kdy" value={dailyTime} /> : null}
            {age ? <Fact label="Věk" value={age} /> : null}
            {group ? <Fact label="Skupina" value={group} /> : null}
          </dl>
        ) : null}

        {/* podrobnosti na rozkliknutí */}
        <div className="border-t border-brand-ink/10">
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
            aria-controls={panelId}
            className="flex w-full items-center justify-between gap-4 pb-2 pt-5 text-left text-base font-black text-brand-ink md:pt-6"
          >
            {open ? 'Skrýt podrobnosti' : 'Co je v ceně, co s sebou a dokumenty'}
            <ChevronDown size={20} className={`shrink-0 text-brand-purple transition-transform duration-200 ${open ? 'rotate-180' : ''}`} />
          </button>
          <AnimatePresence initial={false}>
            {open ? (
              <motion.div
                key="details"
                id={panelId}
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.25, ease: EASE }}
                className="overflow-hidden"
              >
                <PlaceDetails product={lead} coaches={coachesForIds(lead.coachIds ?? [])} compact={compact} />
              </motion.div>
            ) : null}
          </AnimatePresence>
        </div>
      </div>
    </article>
  );
}

/** Obrys karty, dokud se turnusy načítají — stejný tvar, ať stránka po načtení neposkočí. */
export function CampPlaceSkeleton() {
  return (
    <div aria-hidden className="rounded-[28px] bg-brand-paper p-2.5 md:rounded-[34px] md:p-3">
      <div className="grid gap-2.5 md:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] md:gap-3">
        <div className="h-[210px] animate-pulse rounded-[20px] bg-brand-ink/10 md:h-[300px] md:rounded-[24px]" />
        <div className="h-[170px] animate-pulse rounded-[20px] bg-brand-ink/[0.07] md:h-[300px] md:rounded-[24px]" />
      </div>
      <div className="px-3.5 pb-6 pt-7 md:px-6 md:pt-9">
        <div className="h-9 w-64 max-w-full animate-pulse rounded-xl bg-brand-ink/10" />
        <div className="mt-3 h-5 w-32 animate-pulse rounded-lg bg-brand-ink/[0.07]" />
        <div className="mt-8 h-14 w-full animate-pulse rounded-full bg-brand-ink/[0.07] md:w-72" />
      </div>
    </div>
  );
}
