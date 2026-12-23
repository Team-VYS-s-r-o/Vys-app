'use client';

import { AnimatePresence, motion } from 'framer-motion';
import { trackEvent } from '@/components/analytics';
import { ArrowLeft, ArrowRight, CalendarDays, CheckCircle2, ChevronDown, ChevronsLeft, ChevronsRight, Clock, CreditCard, MapPin, ScanLine, Search, Users, X , Smile } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { Reveal } from '@/components/animated/reveal';
import { CardRow, LiftCard, useCityPick } from '@/components/card-row';
import { FreeLessonTicket } from '@/components/free-lesson-ticket';
import { CourseLocationsMap, normalizeCity } from '@/components/course-locations-map';
import { useAdminCreatedProducts } from '@/lib/admin-created-products';
import { registerProductInterest } from '@/lib/api-client';
import { type ParentProduct } from '@/lib/portal-content';
import { formatCourseStart, parseScheduleDays, parseScheduleTime } from '@/lib/schedule-days';
import { usePublicCoaches, type PublicCoachSummary } from '@/lib/use-public-coaches';

const VYS_ORG_ID = '00000000-0000-4000-8000-000000000001';

// Výchozí texty pro VYS kroužky — použijí se jen když produkt nemá vlastní
// included_items / bring_items v databázi.
const VYS_WHAT_IS_INCLUDED = [
  'Permanentka 10 nebo 15 vstupů',
  'NFC docházka v rodičovském přehledu',
  'Skill tree s XP a barevnými náramky',
  'Profesionální trenéři a žíněnky',
];
const VYS_WHAT_TO_BRING = [
  'Sálové boty se světlou podrážkou',
  'Volné tričko',
  'Tepláky nebo volné kraťasy',
  'Pití',
];

// ─── Weekend calendar helpers ─────────────────────────────────────────────────

type Weekend = { sat: Date; sun: Date };

/** Returns the next N upcoming weekends (starting from today or next Saturday) */
function buildUpcomingWeekends(count = 10): Weekend[] {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  // Find nearest upcoming Saturday
  const dayOfWeek = today.getDay(); // 0=Sun … 6=Sat
  const daysUntilSat = dayOfWeek === 6 ? 0 : (6 - dayOfWeek);
  const firstSat = new Date(today);
  firstSat.setDate(today.getDate() + daysUntilSat);
  const weekends: Weekend[] = [];
  for (let i = 0; i < count; i++) {
    const sat = new Date(firstSat);
    sat.setDate(firstSat.getDate() + i * 7);
    const sun = new Date(sat);
    sun.setDate(sat.getDate() + 1);
    weekends.push({ sat, sun });
  }
  return weekends;
}

function parsePrimaryMetaDate(meta: string): string | null {
  // Parses "13. 6. 2026 · 10:00 - 17:00" → "2026-06-13"
  const m = meta.match(/(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/);
  if (!m) return null;
  return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function formatWeekendLabel(w: Weekend): string {
  const opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'numeric' };
  const satStr = w.sat.toLocaleDateString('cs-CZ', opts);
  const sunStr = w.sun.toLocaleDateString('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric' });
  return `${satStr} – ${sunStr}`;
}

function dayLabel(d: Date): string {
  return d.toLocaleDateString('cs-CZ', { weekday: 'short', day: 'numeric', month: 'numeric' });
}

// ─── Workshop Browser (city filter + weekend calendar) ───────────────────────

const CITIES = ['Vše', 'Praha', 'Brno', 'Ostrava'] as const;
type CityFilter = (typeof CITIES)[number];

export function WorkshopBrowser() {
  const { products, loading, error } = useAdminCreatedProducts();
  const { coachesForIds } = usePublicCoaches();
  const workshops = products.filter((p) => p.type === 'Workshop');

  const weekends = useMemo(() => buildUpcomingWeekends(12), []);
  const [weekendIdx, setWeekendIdx] = useState(0);
  const [cityFilter, setCityFilter] = useState<CityFilter>('Vše');
  const [trickSearch, setTrickSearch] = useState('');

  // Po načtení skoč rovnou na první víkend, kde nějaký workshop je — ať
  // návštěvník nevidí prázdné "Tento víkend žádný workshop".
  const autoJumpedRef = useRef(false);
  useEffect(() => {
    if (autoJumpedRef.current || workshops.length === 0) return;
    autoJumpedRef.current = true;
    const firstIdx = weekends.findIndex((w) =>
      workshops.some((ws) => {
        const d = parsePrimaryMetaDate(ws.primaryMeta);
        return d === isoDate(w.sat) || d === isoDate(w.sun);
      }),
    );
    if (firstIdx > 0) setWeekendIdx(firstIdx);
  }, [workshops, weekends]);

  const selectedWeekend = weekends[weekendIdx];

  // Collect all unique trick names from all workshops for the suggestion dropdown
  const allTricks = useMemo(() => {
    const names = new Set<string>();
    for (const w of workshops) {
      for (const t of w.trainingFocus) {
        if (t) names.add(t);
      }
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b, 'cs'));
  }, [workshops]);

  const trickSearchLower = trickSearch.trim().toLowerCase();

  const filteredSuggestions = useMemo(() => {
    if (!trickSearchLower) return [];
    return allTricks.filter((t) => t.toLowerCase().includes(trickSearchLower));
  }, [allTricks, trickSearchLower]);

  const filteredWorkshops = useMemo(() => {
    return workshops.filter((w) => {
      const date = parsePrimaryMetaDate(w.primaryMeta);
      const matchesWeekend = trickSearchLower
        ? true // when searching by trick, ignore weekend filter
        : date
          ? date === isoDate(selectedWeekend.sat) || date === isoDate(selectedWeekend.sun)
          : false;
      const matchesCity = cityFilter === 'Vše' || w.city.toLowerCase().includes(cityFilter.toLowerCase());
      const matchesTrick = !trickSearchLower || w.trainingFocus.some((t) => t.toLowerCase().includes(trickSearchLower));
      return matchesWeekend && matchesCity && matchesTrick;
    });
  }, [workshops, selectedWeekend, cityFilter, trickSearchLower]);

  // How many workshops exist per weekend (for dot indicators)
  const weekendCounts = useMemo(() => {
    return weekends.map((w) =>
      workshops.filter((ws) => {
        const d = parsePrimaryMetaDate(ws.primaryMeta);
        return d === isoDate(w.sat) || d === isoDate(w.sun);
      }).length,
    );
  }, [workshops, weekends]);

  if (loading) return <CatalogInlineState label="Načítám aktuální workshopy s youtuberem..." />;
  if (error) return <CatalogInlineState label="Aktuální workshopy s youtuberem se nepodařilo načíst." />;

  return (
    <div className="space-y-6">
      {/* City filter */}
      <div className="flex flex-wrap gap-2">
        {CITIES.map((city) => (
          <button
            key={city}
            type="button"
            onClick={() => setCityFilter(city)}
            className={`rounded-[14px] px-4 py-2 text-sm font-black transition ${cityFilter === city ? 'bg-brand-purple text-white shadow-brand' : 'border border-brand-purple/15 bg-white text-brand-ink-soft hover:bg-brand-purple/5 hover:text-brand-purple'}`}
          >
            {city}
          </button>
        ))}
      </div>

      {/* Trick search */}
      <div className="relative">
        <div className="pointer-events-none absolute inset-y-0 left-4 flex items-center text-brand-purple/50">
          <Search size={16} />
        </div>
        <input
          type="text"
          value={trickSearch}
          onChange={(e) => setTrickSearch(e.target.value)}
          placeholder="Hledat podle triku (Backflip, Safety roll…)"
          className="w-full rounded-[14px] border border-brand-purple/15 bg-white py-3 pl-10 pr-10 text-sm font-bold text-brand-ink placeholder:text-brand-ink-soft/50 outline-none focus:border-brand-purple/40 focus:ring-2 focus:ring-brand-purple/10 transition"
        />
        {trickSearch && (
          <button
            type="button"
            onClick={() => setTrickSearch('')}
            className="absolute inset-y-0 right-3 flex items-center text-brand-ink-soft/60 hover:text-brand-ink transition"
          >
            <X size={16} />
          </button>
        )}
        {/* Autocomplete suggestions */}
        {filteredSuggestions.length > 0 && (
          <ul className="absolute left-0 right-0 top-full z-20 mt-1 max-h-48 overflow-y-auto rounded-[14px] border border-brand-purple/15 bg-white shadow-brand-soft">
            {filteredSuggestions.map((trick) => (
              <li key={trick}>
                <button
                  type="button"
                  onClick={() => setTrickSearch(trick)}
                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm font-bold text-brand-ink hover:bg-brand-purple/5 hover:text-brand-purple transition"
                >
                  <Search size={13} className="shrink-0 text-brand-purple/40" />
                  {trick}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Active trick filter badge */}
      {trickSearchLower && (
        <div className="flex items-center gap-2 rounded-[12px] border border-brand-purple/15 bg-brand-purple/5 px-4 py-2 text-sm font-black text-brand-purple">
          <Search size={14} />
          Triky obsahující: <span className="font-black">{trickSearch.trim()}</span>
          <button type="button" onClick={() => setTrickSearch('')} className="ml-auto text-brand-purple/60 hover:text-brand-purple transition">
            <X size={14} />
          </button>
          {!trickSearchLower && null}
        </div>
      )}

      {/* Weekend calendar */}
      <div className="rounded-[24px] border border-brand-purple/12 bg-white p-5 shadow-brand-soft">
        <div className="mb-4 flex items-center gap-2 text-xs font-black uppercase text-brand-ink-soft">
          <CalendarDays size={14} />
          Víkend
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            disabled={weekendIdx === 0}
            onClick={() => setWeekendIdx((i) => i - 1)}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-brand-purple/15 bg-brand-paper text-brand-ink-soft transition hover:bg-brand-purple hover:text-white disabled:pointer-events-none disabled:opacity-30"
          >
            <ArrowLeft size={16} />
          </button>

          <div className="flex-1 text-center">
            <p className="text-xl font-black text-brand-ink md:text-2xl">{formatWeekendLabel(selectedWeekend)}</p>
            <div className="mt-2 flex justify-center gap-1.5">
              <span className="rounded-full bg-brand-paper px-2.5 py-1 text-xs font-bold text-brand-ink-soft">So {dayLabel(selectedWeekend.sat).split(' ').slice(1).join(' ')}</span>
              <span className="text-brand-ink-soft/40 text-xs font-bold self-center">·</span>
              <span className="rounded-full bg-brand-paper px-2.5 py-1 text-xs font-bold text-brand-ink-soft">Ne {dayLabel(selectedWeekend.sun).split(' ').slice(1).join(' ')}</span>
            </div>
          </div>

          <button
            type="button"
            disabled={weekendIdx === weekends.length - 1}
            onClick={() => setWeekendIdx((i) => i + 1)}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-brand-purple/15 bg-brand-paper text-brand-ink-soft transition hover:bg-brand-purple hover:text-white disabled:pointer-events-none disabled:opacity-30"
          >
            <ArrowRight size={16} />
          </button>
        </div>

        {/* Dot indicators for next weekends */}
        <div className="mt-4 flex justify-center gap-1.5">
          {weekends.slice(0, 8).map((_, i) => (
            <button
              key={i}
              type="button"
              onClick={() => setWeekendIdx(i)}
              className={`h-2 rounded-full transition-all ${i === weekendIdx ? 'w-5 bg-brand-purple' : weekendCounts[i] > 0 ? 'w-2 bg-brand-purple/40' : 'w-2 bg-brand-purple/15'}`}
            />
          ))}
        </div>
      </div>

      {/* Workshop cards */}
      {filteredWorkshops.length === 0 ? (
        <div className="rounded-brand border border-brand-purple/12 bg-white p-8 text-center shadow-brand-soft">
          <CalendarDays size={32} className="mx-auto mb-3 text-brand-purple/30" />
          <p className="font-black text-brand-ink">
            {trickSearchLower ? `Žádný workshop s trikem "${trickSearch.trim()}"` : 'Tento víkend žádný workshop s youtuberem'}
          </p>
          <p className="mt-1 text-sm font-bold text-brand-ink-soft">
            {trickSearchLower
              ? 'Zkus jiné jméno triku nebo vymaž filtr.'
              : `${cityFilter !== 'Vše' ? `V ${cityFilter} ` : ''}Zkus jiný víkend nebo vyber jiné město.`}
          </p>
        </div>
      ) : (
        <>
          {filteredWorkshops.length > 1 ? (
            <div className="flex items-center justify-center gap-2 text-[12.5px] font-black uppercase tracking-wide text-brand-ink-soft md:text-[11px]">
              <motion.span animate={{ x: [-3, 3, -3] }} transition={{ repeat: Infinity, duration: 1.3, ease: 'easeInOut' }} className="inline-flex">
                <ChevronsLeft size={16} className="text-brand-purple" />
              </motion.span>
              Potáhni prstem pro další workshopy s youtuberem
              <motion.span animate={{ x: [3, -3, 3] }} transition={{ repeat: Infinity, duration: 1.3, ease: 'easeInOut' }} className="inline-flex">
                <ChevronsRight size={16} className="text-brand-purple" />
              </motion.span>
            </div>
          ) : null}
          <div className="flex snap-x snap-mandatory items-start gap-4 overflow-x-auto overscroll-x-contain scroll-smooth pb-4 pt-2 touch-pan-x sm:gap-5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {filteredWorkshops.map((workshop) => (
              <div key={workshop.id} className="w-[92%] shrink-0 snap-center [scroll-snap-stop:always] sm:w-[70%] lg:w-[55%]">
                <WorkshopPublicCard product={workshop} coaches={coachesForIds(workshop.coachIds ?? [])} />
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

export function AdminCreatedWorkshopCards({ startDelay = 0 }: { startDelay?: number }) {
  const { products, loading, error } = useAdminCreatedProducts();
  const { coachesForIds } = usePublicCoaches();
  const workshops = products.filter((product) => product.type === 'Workshop');

  if (loading) {
    return <CatalogInlineState label="Načítám aktuální workshopy s youtuberem..." />;
  }

  if (error) {
    return <CatalogInlineState label="Aktuální workshopy s youtuberem se nepodařilo načíst." />;
  }

  if (workshops.length === 0) {
    return (
      <div className="col-span-full rounded-brand border border-brand-purple/12 bg-white p-8 shadow-brand-soft">
        <p className="text-xs font-black uppercase text-brand-pink">Brzy</p>
        <h3 className="mt-2 text-xl font-black text-brand-ink">Žádné aktuální workshopy s youtuberem</h3>
        <p className="mt-2 text-sm font-bold leading-6 text-brand-ink-soft">Nové workshopy s youtuberem přidáváme průběžně. Sleduj nás na sociálních sítích nebo se přihlas do portálu a dostaneš upozornění, jakmile vypíšeme termín.</p>
      </div>
    );
  }

  return (
    <>
      {workshops.map((workshop, index) => (
        <Reveal key={workshop.id} delay={startDelay + index * 80}>
          <WorkshopPublicCard product={workshop} coaches={coachesForIds(workshop.coachIds ?? [])} />
        </Reveal>
      ))}
    </>
  );
}

function CatalogInlineState({ label }: { label: string }) {
  return (
    <div className="col-span-full rounded-brand border border-brand-purple/12 bg-white p-8 text-sm font-black text-brand-ink-soft shadow-brand-soft">
      {label}
    </div>
  );
}

export function AdminCreatedCourseCards({ startDelay = 0 }: { startDelay?: number }) {
  const { products } = useAdminCreatedProducts();
  const courseGroups = groupCoursesByVenue(publicProductsByType(products, 'Krouzek'));

  return (
    <>
      {courseGroups.map((group, index) => (
        <CoursePublicCard key={group[0].id} products={group} delay={startDelay + index * 55} />
      ))}
    </>
  );
}

export function PublicCourseCatalog() {
  const { products, loading, error } = useAdminCreatedProducts();
  // Drží se v paměti: výběr města pak překreslí jen karty, kterých se týká, ne celou nabídku.
  const { courses, courseGroups, locations } = useMemo(() => {
    const list = publicProductsByType(products, 'Krouzek');
    const groups = groupCoursesByVenue(list);
    return {
      courses: list,
      courseGroups: groups,
      locations: groups.map((group) => ({ city: group[0].city, venue: group[0].venue, latitude: group[0].latitude, longitude: group[0].longitude, interest: group.every((item) => item.interestMode) })),
    };
  }, [products]);
  const areaRef = useRef<HTMLElement>(null);
  const { focus, pick, warm } = useCityPick(areaRef);

  return (
    <section ref={areaRef} className="group/pick w-full py-6 md:py-10">
      <FreeLessonTicket />

      {/* Mapa jde první — rodič nejdřív najde své město, klik na něj sjede na kartu. */}
      {courseGroups.length > 0 ? (
        <Reveal>
          <CourseLocationsMap locations={locations} onCityPick={pick} onCityHover={warm} activeCity={focus?.city ?? null} />
        </Reveal>
      ) : null}

      <CatalogState loading={loading} error={error} empty={!loading && courses.length === 0} emptyTitle="Žádné kroužky nejsou aktuálně vypsané" emptyText="Jakmile admin zveřejní lokalitu v databázi, objeví se tady s aktuální kapacitou." loadingSkeleton={<CourseCatalogSkeleton />} />

      {courseGroups.length > 1 ? (
        <div className="mt-6 flex items-center justify-center gap-2 text-[12.5px] font-black uppercase tracking-wide text-brand-ink-soft md:text-[11px]">
          <motion.span animate={{ x: [-3, 3, -3] }} transition={{ repeat: Infinity, duration: 1.3, ease: 'easeInOut' }} className="inline-flex">
            <ChevronsLeft size={16} className="text-brand-purple" />
          </motion.span>
          Potáhni prstem pro další lokality
          <motion.span animate={{ x: [3, -3, 3] }} transition={{ repeat: Infinity, duration: 1.3, ease: 'easeInOut' }} className="inline-flex">
            <ChevronsRight size={16} className="text-brand-purple" />
          </motion.span>
        </div>
      ) : null}

      {courseGroups.length > 0 ? (
        <CardRow align="stretch">
          {courseGroups.map((group, index) => {
            const city = normalizeCity(group[0].city);
            const state = !focus?.landed ? 'rest' : focus.city === city ? 'picked' : 'aside';
            return (
              <div
                key={group[0].id}
                data-city={city}
                // Zvednutá karta leží nad sousedy; dolů mezi ně se vrátí, až dosedne.
                className={`relative w-[91%] shrink-0 snap-center [scroll-snap-stop:always] sm:w-[47%] xl:w-[31.5%] ${state === 'picked' ? 'z-10' : 'z-0 [transition:z-index_0s_500ms]'}`}
              >
                <div data-slide className="h-full">
                  <LiftCard state={state}>
                    <CoursePublicCard products={group} delay={index * 55} picked={state === 'picked'} />
                  </LiftCard>
                </div>
              </div>
            );
          })}
        </CardRow>
      ) : null}

    </section>
  );
}

export function PublicCampCatalog() {
  const { products, loading, error } = useAdminCreatedProducts();
  const { coachesForIds } = usePublicCoaches();
  const camps = publicProductsByType(products, 'Tabor');

  return (
    <section className="w-full py-2 md:py-4">
      {/* Nadpis „Vyber si turnus" má stránka nad světlým panelem, druhý sem nepatří. */}
      <CatalogState loading={loading} error={error} empty={!loading && camps.length === 0} emptyTitle="Žádné tábory nejsou aktuálně vypsané" emptyText="Turnusy se zobrazují až z publikovaných produktů v administraci." />

      {camps.length > 1 ? (
        <div className="mt-6 flex items-center justify-center gap-2 text-[12.5px] font-black uppercase tracking-wide text-brand-ink-soft md:text-[11px]">
          <motion.span animate={{ x: [-3, 3, -3] }} transition={{ repeat: Infinity, duration: 1.3, ease: 'easeInOut' }} className="inline-flex">
            <ChevronsLeft size={16} className="text-brand-purple" />
          </motion.span>
          Potáhni prstem pro další turnusy
          <motion.span animate={{ x: [3, -3, 3] }} transition={{ repeat: Infinity, duration: 1.3, ease: 'easeInOut' }} className="inline-flex">
            <ChevronsRight size={16} className="text-brand-purple" />
          </motion.span>
        </div>
      ) : null}

      {camps.length > 0 ? (
        <CardRow align="start">
          {camps.map((camp) => (
            // Jediný turnus stojí uprostřed přes celou šířku telefonu; víc turnusů se posouvá do strany.
            <div key={camp.id} className={camps.length === 1 ? 'mx-auto w-full shrink-0 sm:w-[78%] lg:w-[58%]' : 'w-[92%] shrink-0 snap-center [scroll-snap-stop:always] sm:w-[70%] lg:w-[55%]'}>
              <CampPublicCard product={camp} coaches={coachesForIds(camp.coachIds ?? [])} />
            </div>
          ))}
        </CardRow>
      ) : null}
    </section>
  );
}

function publicProductsByType(products: ParentProduct[], type: ParentProduct['type']) {
  return products
    .filter((product) => product.type === type && (type !== 'Krouzek' || !product.id.endsWith('-15')))
    .sort((a, b) => a.city.localeCompare(b.city, 'cs') || a.venue.localeCompare(b.venue, 'cs'));
}

function venueKey(value: string) {
  return value.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function startMinutes(primaryMeta: string) {
  const match = primaryMeta.match(/(\d{1,2}):(\d{2})/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
}

/** Sloučí kroužky na stejné tělocvičně (stejné město + stejná tělocvična) do jedné karty. */
function groupCoursesByVenue(courses: ParentProduct[]): ParentProduct[][] {
  const groups = new Map<string, ParentProduct[]>();
  for (const course of courses) {
    // Kroužek ve sběru zájmu má vlastní kartu — nesmí „zežloutit" prodejní termíny stejné tělocvičny.
    const key = `${venueKey(course.city)}|${venueKey(course.venue)}|${course.interestMode ? 'zajem' : 'prodej'}`;
    const list = groups.get(key);
    if (list) list.push(course);
    else groups.set(key, [course]);
  }
  return Array.from(groups.values()).map((list) => list.slice().sort((a, b) => startMinutes(a.primaryMeta) - startMinutes(b.primaryMeta)));
}

function skillLabel(product: ParentProduct) {
  return product.skillCategory === 'zacatecnici' ? 'Začátečníci' : product.skillCategory === 'pokrocili' ? 'Pokročilí' : 'Všechny úrovně';
}

function skillBadge(product: ParentProduct) {
  if (product.skillCategory === 'zacatecnici') return { label: 'Začátečníci', dot: 'bg-emerald-500', text: 'text-emerald-600' };
  if (product.skillCategory === 'pokrocili') return { label: 'Pokročilí', dot: 'bg-red-500', text: 'text-red-600' };
  return { label: 'Pro všechny', dot: 'bg-amber-500', text: 'text-amber-600' };
}

/**
 * Pulzující blok místo točícího se kolečka — stejný princip jako
 * `components/animated/skeleton.tsx` v aplikaci: ukazuje obrys obsahu, který se
 * načítá, a všechny bloky dýchají ve stejném rytmu (animate-pulse na rodiči).
 */
function SkeletonBlock({ className = '' }: { className?: string }) {
  return <div className={`rounded-[10px] bg-brand-ink/[0.09] ${className}`} />;
}

/** Obrys karty kroužku: fotka, název, město, box s termíny a tlačítko. */
function CourseCardSkeleton() {
  return (
    <div className="flex h-full flex-col overflow-hidden rounded-[30px] border border-brand-purple/12 bg-white shadow-brand-soft">
      <div className="relative h-[210px] shrink-0 bg-brand-ink/[0.07]">
        <div className="absolute left-3 top-3 h-8 w-24 rounded-[16px] bg-white/70" />
      </div>
      <div className="flex flex-1 flex-col p-5">
        <SkeletonBlock className="h-6 w-[72%]" />
        <SkeletonBlock className="mt-3 h-4 w-[44%]" />
        <div className="mt-4 grid gap-2.5 rounded-[22px] bg-brand-paper p-3">
          <div className="flex items-center justify-between gap-2">
            <SkeletonBlock className="h-4 w-[58%]" />
            <SkeletonBlock className="h-3 w-[22%]" />
          </div>
          <div className="flex items-center justify-between gap-2">
            <SkeletonBlock className="h-4 w-[48%]" />
            <SkeletonBlock className="h-3 w-[26%]" />
          </div>
          <SkeletonBlock className="h-4 w-[62%]" />
        </div>
        <div className="mt-auto pt-3">
          <SkeletonBlock className="h-[50px] rounded-[16px]" />
        </div>
      </div>
    </div>
  );
}

/**
 * Obrys celé nabídky v pořadí, v jakém se pak vykreslí: nejdřív mapa „Kde nás
 * najdeš" (hlavička + plocha mapy se stejnou výškou), pod ní tři karty ve stejně
 * širokém karuselu jako ostrý seznam — po načtení nic nepřeskočí.
 */
export function CourseCatalogSkeleton() {
  return (
    <div className="animate-pulse" aria-hidden="true">
      <div className="mt-10">
        <div className="flex items-center gap-3">
          <SkeletonBlock className="h-10 w-10 shrink-0 rounded-xl" />
          <div className="grid gap-1.5">
            <SkeletonBlock className="h-6 w-44" />
            <SkeletonBlock className="h-3.5 w-56" />
          </div>
        </div>
        <SkeletonBlock className="mt-4 h-[380px] w-full rounded-[24px] md:h-[460px]" />
      </div>
      {/* řádek „Potáhni prstem pro další lokality" — drží stejný odstup jako ostrá stránka */}
      <SkeletonBlock className="mx-auto mt-6 h-4 w-64" />
      <div className="-mx-4 -mb-16 -mt-[15px] flex items-stretch gap-4 overflow-hidden px-4 pb-20 pt-12 sm:gap-5 md:-mx-6 md:px-6 lg:-mx-8 lg:px-8">
        {[0, 1, 2, 3].map((index) => (
          <div key={index} className="w-[91%] shrink-0 sm:w-[47%] xl:w-[31.5%]">
            <CourseCardSkeleton />
          </div>
        ))}
      </div>
      <span className="sr-only">Načítám aktuální nabídku kroužků…</span>
    </div>
  );
}

function CatalogState({ loading, error, empty, emptyTitle, emptyText, loadingSkeleton }: { loading: boolean; error: string | null; empty: boolean; emptyTitle: string; emptyText: string; loadingSkeleton?: ReactNode }) {
  if (loading) {
    if (loadingSkeleton) return <>{loadingSkeleton}</>;
    return <div className="mt-6 rounded-brand border border-brand-purple/12 bg-white p-5 text-sm font-black text-brand-ink-soft shadow-brand-soft">Načítám aktuální nabídku...</div>;
  }

  if (error) {
    return <div className="mt-6 rounded-brand border border-brand-pink/25 bg-white p-5 text-sm font-black text-brand-ink-soft shadow-brand-soft">Nabídku se nepodařilo načíst: {error}</div>;
  }

  if (empty) {
    return (
      <div className="mt-6 rounded-brand border border-brand-purple/12 bg-white p-6 shadow-brand-soft">
        <p className="text-xs font-black uppercase text-brand-pink">Brzy</p>
        <h3 className="mt-2 text-xl font-black text-brand-ink">{emptyTitle}</h3>
        <p className="mt-2 text-sm font-bold leading-6 text-brand-ink-soft">{emptyText}</p>
      </div>
    );
  }

  return null;
}

export function AdminCreatedCourseDetail({ productId }: { productId: string }) {
  const { products } = useAdminCreatedProducts();
  const { coaches: allCoaches, coachesForIds } = usePublicCoaches();
  const [loaded, setLoaded] = useState(false);

  useEffect(() => setLoaded(true), []);

  const product = products.find((item) => item.id === productId && item.type === 'Krouzek');

  // Meta/GA4: zhlédnutí detailu kroužku (parametry město + kroužek pro optimalizaci reklam).
  const trackedRef = useRef(false);
  useEffect(() => {
    if (!product || trackedRef.current) return;
    trackedRef.current = true;
    trackEvent('ViewContent', { content_ids: [product.id], content_name: product.title, content_type: 'product', city: product.city, value: product.price, currency: 'CZK' });
  }, [product]);

  if (!loaded) {
    return (
      <article className="section-shell py-10">
        <div className="rounded-brand border border-brand-purple/12 bg-white p-6 text-sm font-bold text-brand-ink-soft shadow-brand-soft">Načítám kroužek...</div>
      </article>
    );
  }

  if (!product) {
    return (
      <article className="section-shell py-10">
        <Link href="/krouzky" className="inline-flex items-center gap-2 text-sm font-bold text-brand-ink-soft transition-colors hover:text-brand-purple">
          <ArrowLeft size={17} />
          Všechny kroužky
        </Link>
        <div className="mt-7 rounded-brand border border-brand-purple/12 bg-white p-6 shadow-brand-soft">
          <h1 className="text-2xl font-black text-brand-ink">Kroužek není aktuálně zveřejněný</h1>
          <p className="mt-2 text-sm font-bold leading-6 text-brand-ink-soft">Detail se zobrazuje jen pro publikované produkty z databáze.</p>
        </div>
      </article>
    );
  }

  const gallery = product.gallery.length ? product.gallery : [product.heroImage];
  const [hero, ...rest] = gallery;
  const { day, time } = splitCourseMeta(product.primaryMeta);
  const sameVenue = products
    .filter((item) => item.type === 'Krouzek' && !item.id.endsWith('-15') && !item.interestMode && venueKey(item.city) === venueKey(product.city) && venueKey(item.venue) === venueKey(product.venue))
    .sort((a, b) => startMinutes(a.primaryMeta) - startMinutes(b.primaryMeta));
  const group = sameVenue.length > 0 ? sameVenue : [product];
  // Trenéři na lokaci = trenéři přiřazení na produktech této lokace + trenéři,
  // kteří mají lokaci v profilu (assigned_courses „Město · venue").
  const groupCoachIds = Array.from(new Set(group.flatMap((item) => item.coachIds ?? [])));
  const assignedCoaches = coachesForIds(groupCoachIds);
  const locationLabel = venueKey(`${product.city} · ${product.venue}`);
  const locationCoaches = allCoaches.filter((coach) => (coach.locations ?? []).some((location) => venueKey(location) === locationLabel));
  const coaches = [...assignedCoaches, ...locationCoaches.filter((coach) => !assignedCoaches.some((assigned) => assigned.id === coach.id))];
  const merged = group.length > 1;
  const scheduleDays = parseScheduleDays(product.primaryMeta);
  const multiDay = !merged && scheduleDays.length >= 2;
  const uniformLevel = group.every((item) => item.skillCategory === product.skillCategory);
  const minPrice = Math.min(...group.map((item) => item.price));
  // Body sekcí jsou per produkt; u VYS kroužků bez vlastních bodů padáme na výchozí texty.
  const isVysProduct = product.orgId === VYS_ORG_ID || !product.orgId;
  const includedItems = product.includedItems && product.includedItems.length > 0
    ? product.includedItems
    : isVysProduct ? VYS_WHAT_IS_INCLUDED : [];
  const bringItems = product.bringItems && product.bringItems.length > 0
    ? product.bringItems
    : isVysProduct ? VYS_WHAT_TO_BRING : [];

  return (
    <article className="section-shell py-10">
      <Reveal>
        <div className="flex flex-wrap items-center gap-3 text-sm font-bold">
          <Link href="/krouzky" className="inline-flex items-center gap-2 text-brand-ink-soft transition-colors hover:text-brand-purple">
            <ArrowLeft size={17} />
            Všechny kroužky
          </Link>
        </div>
      </Reveal>

      <div className="mt-7 grid gap-6 lg:grid-cols-[1.4fr_0.9fr]">
        <Reveal>
          <div className="space-y-3">
            <div className="relative aspect-[4/3] overflow-hidden rounded-brand bg-white shadow-brand-float">
              <ProductImage src={hero} alt={product.venue} className="h-full w-full object-cover" />
              <div aria-hidden className="absolute inset-0 bg-[linear-gradient(to_bottom,rgba(23,18,32,0)_42%,rgba(23,18,32,0.68)_100%)]" />
              <div className="absolute bottom-0 left-0 p-6 text-white">
                <p className="text-sm font-black uppercase text-brand-lime">{product.city}</p>
                <h1 className="mt-2 text-4xl font-black leading-tight md:text-6xl">{product.venue}</h1>
              </div>
            </div>
            {rest.length ? (
              <div className="grid grid-cols-3 gap-3">
                {rest.slice(0, 6).map((src, idx) => (
                  <div key={`${src}-${idx}`} className="relative aspect-square overflow-hidden rounded-brand bg-white shadow-brand-soft">
                    <ProductImage src={src} alt="" sizes="(max-width: 768px) 50vw, 25vw" className="h-full w-full object-cover" />
                  </div>
                ))}
              </div>
            ) : null}
            {typeof product.latitude === 'number' && typeof product.longitude === 'number' ? (
              // OSM embed neumí hledat podle adresy (parametr query neexistuje — ukázal by celý svět),
              // mapa se proto staví z bboxu kolem souřadnic produktu s markerem na tělocvičně.
              <div className="overflow-hidden rounded-brand shadow-brand-soft">
                <iframe
                  title="Mapa místa"
                  src={`https://www.openstreetmap.org/export/embed.html?bbox=${product.longitude - 0.006},${product.latitude - 0.003},${product.longitude + 0.006},${product.latitude + 0.003}&layer=mapnik&marker=${product.latitude},${product.longitude}`}
                  className="h-64 w-full border-0"
                  loading="lazy"
                  referrerPolicy="no-referrer-when-downgrade"
                />
              </div>
            ) : null}
          </div>
        </Reveal>

        <Reveal delay={120}>
          <div className="sticky top-24 rounded-brand border border-brand-purple/12 bg-white p-6 shadow-brand">
            <div>
              <p className="text-xs font-black uppercase text-brand-cyan">Rezervace kroužku</p>
              <h2 className="mt-2 text-3xl font-black text-brand-ink">{product.city} · {product.venue}</h2>
              <p className="mt-3 text-sm leading-6 text-slate-600">{product.billingModel === 'membership' ? 'Členství na období s NFC docházkou, skill tree a rodičovským přehledem — vstupy se nepočítají, chodí se neomezeně.' : 'Permanentka 10 nebo 15 vstupů s NFC docházkou, skill tree a rodičovským přehledem.'}</p>
            </div>

            <div className="mt-5 grid gap-3 text-sm font-bold text-slate-700">
              {merged ? (
                group.map((item) => {
                  const meta = splitCourseMeta(item.primaryMeta);
                  return <Stat key={item.id} icon={<CalendarDays size={18} />} label={`${meta.day} · ${meta.time}`} value={skillLabel(item)} />;
                })
              ) : (
                <>
                  <Stat icon={<CalendarDays size={18} />} label="Den" value={day} />
                  <Stat icon={<Clock size={18} />} label="Čas" value={time} />
                  <Stat icon={<CheckCircle2 size={18} />} label="Úroveň" value={skillLabel(product)} />
                  <Stat icon={<Users size={18} />} label="Živá kapacita" value={`${product.capacityCurrent}/${product.capacityTotal} dětí`} />
                </>
              )}
              {product.ageFrom && product.ageTo ? (
                <Stat icon={<Smile size={18} />} label="Věk" value={`${product.ageFrom}–${product.ageTo} let`} />
              ) : null}
              <Stat icon={<CreditCard size={18} />} label="Cena" value={`od ${minPrice.toLocaleString('cs-CZ')} Kč`} />
              <Stat icon={<MapPin size={18} />} label="Místo" value={`${product.city} · ${product.venue}`} />
            </div>
            {merged ? (
              group.map((item) => {
                const meta = splitCourseMeta(item.primaryMeta);
                return (
                  <div key={item.id}>
                    <p className="mt-4 text-xs font-black uppercase text-slate-500">
                      {meta.day} · {meta.time} <span className="text-brand-purple-deep">({skillLabel(item)})</span>
                    </p>
                    <CourseCapacityMeter current={item.capacityCurrent} total={item.capacityTotal} />
                  </div>
                );
              })
            ) : (
              <CourseCapacityMeter current={product.capacityCurrent} total={product.capacityTotal} />
            )}
            {multiDay ? (
              <p className="mt-4 rounded-[14px] bg-brand-purple-light px-3 py-2 text-xs font-black leading-5 text-brand-purple-deep">
                Při přihlášce si vybereš {scheduleDays.join(', ')}, nebo oba dny — cena je stejná.
              </p>
            ) : merged ? (
              <p className="mt-4 rounded-[14px] bg-brand-purple-light px-3 py-2 text-xs font-black leading-5 text-brand-purple-deep">
                Na tomhle místě běží kroužek ve více časech. Při přihlášce v aplikaci si vybereš čas, který vám sedí{uniformLevel ? '' : ' — každý čas má svoji úroveň'}.
              </p>
            ) : null}

            <div className="mt-5 border-t border-black/10 pt-5">
              <p className="text-xs font-black uppercase text-slate-500">Trenéři na lokaci</p>
              <div className="mt-3 grid gap-2">
                {coaches.length > 0 ? coaches.map((coach) => <CoachCompact key={coach.id} name={coach.name} photoUrl={coach.photoUrl} />) : <p className="rounded-brand bg-brand-paper p-3 text-sm font-bold leading-6 text-brand-ink-soft">Trenér se pro tuto lokaci doplní v administraci.</p>}
              </div>
            </div>

            {includedItems.length > 0 ? (
              <div className="mt-5 border-t border-black/10 pt-5">
                <p className="text-xs font-black uppercase text-slate-500">Co je v ceně</p>
                <ul className="mt-3 space-y-2 text-sm leading-6 text-slate-600">
                  {includedItems.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {bringItems.length > 0 ? (
              <div className="mt-5 border-t border-black/10 pt-5">
                <p className="text-xs font-black uppercase text-slate-500">Co s sebou</p>
                <ul className="mt-3 space-y-2 text-sm leading-6 text-slate-600">
                  {bringItems.map((item) => (
                    <li key={item} className="flex items-start gap-2">
                      <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-brand-cyan" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {product.interestMode ? (
              <div className="mt-6 rounded-brand border-2 border-amber-400/80 bg-amber-50 p-4">
                <p className="text-xs font-black uppercase text-amber-600">Sbíráme zájem</p>
                <p className="mt-1 text-sm font-bold leading-5 text-brand-ink-soft">Kroužek otevřeme, až se nasbírá dost zájemců. Nech nám nezávazně kontakt.</p>
                <CourseInterestForm productId={product.id} />
              </div>
            ) : (
              <>
                <Link href="/aplikace" className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-brand bg-gradient-brand px-6 py-4 text-sm font-black text-white shadow-brand-soft transition-transform hover:-translate-y-0.5">
                  <CreditCard size={18} />
                  Stáhnout aplikaci
                </Link>
                <p className="mt-3 inline-flex items-center justify-center gap-2 text-center text-xs font-bold text-slate-500">
                  <ScanLine size={15} />
                  Platba kartou přes Stripe, potvrzení e-mailem.
                </p>
              </>
            )}
          </div>
        </Reveal>
      </div>
    </article>
  );
}

function CardMoreInfo({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={className}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex w-full items-center justify-between gap-2 rounded-[16px] bg-brand-paper px-4 py-3 text-sm font-black text-brand-ink transition-colors hover:bg-brand-purple-light"
      >
        {open ? 'Skrýt info' : 'Zobrazit více info'}
        <ChevronDown size={18} className={`text-brand-purple transition-transform duration-300 ${open ? 'rotate-180' : ''}`} />
      </button>
      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            key="more"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 10 }}
              transition={{ duration: 0.3, delay: 0.08, ease: [0.22, 1, 0.36, 1] }}
            >
              {children}
            </motion.div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

function CampPublicCard({ product, coaches = [] }: { product: ParentProduct; coaches?: PublicCoachSummary[] }) {
  const hasImage = Boolean(product.heroImage);
  const age = product.ageFrom && product.ageTo ? `${product.ageFrom}–${product.ageTo} let` : null;
  // Denní čas („Pondělí až pátek, 8:00–16:00"). Starší tábory mají v tom poli jen popisek bez času.
  // Spojovník drží „8:00–16:00" pohromadě, ať se čas nerozlomí na dva řádky.
  const dailyTime = /\d{1,2}[:.]\d{2}/.test(product.secondaryMeta ?? '') ? product.secondaryMeta.replace(/(\d)\s*[–-]\s*(\d)/g, '$1\u2060–\u2060$2') : null;
  const included = (product.includedItems ?? []).filter(Boolean);
  const bring = (product.bringItems ?? []).filter(Boolean);
  return (
    <article className="group h-full overflow-hidden rounded-[30px] border border-brand-purple/12 bg-white shadow-brand transition-all duration-300 hover:-translate-y-1 hover:shadow-brand-float">
      <div className={`relative h-56 overflow-hidden ${hasImage ? '' : 'bg-[radial-gradient(ellipse_at_top_left,#a855f7_0%,#7c3aed_45%,#5b21b6_100%)]'}`}>
        {hasImage ? (
          <ProductImage src={product.heroImage} alt={product.title} className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105" />
        ) : (
          <div aria-hidden className="absolute inset-0 diagonal-rails opacity-[0.07]" />
        )}
        <div aria-hidden className={`absolute inset-0 bg-gradient-to-t ${hasImage ? 'from-black/70 via-black/20 to-transparent' : 'from-black/30 via-transparent to-transparent'}`} />
        <span className="absolute left-4 top-4 inline-flex items-center gap-1.5 rounded-[16px] bg-white/95 px-3 py-1.5 text-xs font-black uppercase text-brand-ink shadow-sm backdrop-blur-sm">
          <CalendarDays size={13} className="text-brand-pink" />
          {product.primaryMeta}
        </span>
        <div className="absolute bottom-4 left-4 pr-4">
          <h3 className="text-balance text-2xl font-black text-white drop-shadow-sm">{product.title || product.venue}</h3>
          <p className="mt-0.5 text-sm font-bold text-white/80">{product.place}</p>
        </div>
      </div>
      <div className="p-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-xs font-black uppercase text-slate-500">Cena</p>
            <p className="mt-1 text-2xl font-black text-brand-ink">{product.priceLabel}</p>
          </div>
          <div className="text-right">
            <p className="text-xs font-black uppercase text-slate-500">Kapacita</p>
            <p className="mt-1 text-lg font-black text-brand-ink">{product.capacityCurrent}/{product.capacityTotal} dětí</p>
          </div>
        </div>
        <CourseCapacityMeter current={product.capacityCurrent} total={product.capacityTotal} />
        {dailyTime || age ? (
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            {dailyTime ? <Stat icon={<Clock size={16} />} label="Kdy" value={dailyTime} /> : null}
            {age ? <Stat icon={<Users size={16} />} label="Pro koho" value={age} /> : null}
          </div>
        ) : null}
        <CardMoreInfo className="mt-5">
          {product.description ? (
            <div className="mt-4 rounded-[20px] bg-brand-paper p-4">
              <p className="text-xs font-black uppercase text-slate-500">O táboře</p>
              <p className="mt-2 text-sm font-bold leading-6 text-brand-ink-soft">{product.description}</p>
            </div>
          ) : null}
          {included.length > 0 ? <CampList title="V ceně" items={included} /> : null}
          {bring.length > 0 ? <CampList title="Co s sebou" items={bring} /> : null}
          <div className="mt-4 rounded-[20px] bg-brand-paper p-4">
            <p className="text-xs font-black uppercase text-slate-500">Přihláška a dokumenty</p>
            <p className="mt-2 text-sm font-bold leading-6 text-brand-ink-soft">
              Všechno vyřídíš v aplikaci. Před platbou podepíšeš jen přihlášku, údaje dítěte jsou předvyplněné. Zdravotní dotazník a prohlášení k odchodu dítěte doplníš po zaplacení.
            </p>
          </div>
          {product.trainingFocus.length > 0 ? (
            <div className="mt-4">
              <p className="text-xs font-black uppercase text-slate-500">Na co se zaměříme</p>
              <div className="mt-2.5 flex flex-wrap gap-2">
                {product.trainingFocus.slice(0, 5).map((focus) => (
                  <span key={focus} className="rounded-[14px] bg-brand-cyan/10 px-3 py-1.5 text-xs font-black text-brand-cyan">{focus}</span>
                ))}
              </div>
            </div>
          ) : null}
          {coaches.length > 0 ? (
            <div className="mt-5 border-t border-black/10 pt-4">
              <p className="text-xs font-black uppercase text-slate-500">Trenéři tábora</p>
              <div className="mt-3 grid gap-2">
                {coaches.map((coach) => <CoachCompact key={coach.id} name={coach.name} photoUrl={coach.photoUrl} />)}
              </div>
            </div>
          ) : null}
        </CardMoreInfo>
        <Link href="/aplikace" className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-brand bg-gradient-brand px-6 py-4 text-sm font-black text-white shadow-brand-soft transition-transform hover:-translate-y-0.5">
          Přihlásit dítě v aplikaci
          <ArrowRight size={18} />
        </Link>
        <p className="mt-3 text-center text-xs font-bold leading-5 text-brand-ink-soft">Přihláška i platba kartou jsou v aplikaci Team VYS.</p>
      </div>
    </article>
  );
}

/** Seznam s fajfkami v kartě tábora (v ceně, co s sebou). */
function CampList({ title, items }: { title: string; items: string[] }) {
  return (
    <div className="mt-4">
      <p className="text-xs font-black uppercase text-slate-500">{title}</p>
      <ul className="mt-2.5 grid gap-2">
        {items.map((item) => (
          <li key={item} className="flex items-start gap-2 text-sm font-bold leading-6 text-brand-ink">
            <CheckCircle2 size={17} className="mt-0.5 shrink-0 text-brand-purple" />
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}

function WorkshopPublicCard({ product, coaches = [] }: { product: ParentProduct; coaches?: PublicCoachSummary[] }) {
  // Hlavní host workshopu — úvodní fotka je vždy fotka hosta.
  const mainGuest = product.importantInfo.find((item) => item.label === 'Hlavní host')?.value;
  return (
    <article className="h-full overflow-hidden rounded-brand border border-brand-purple/12 bg-white shadow-brand">
      <div className={`relative overflow-hidden bg-brand-paper ${mainGuest ? 'h-64' : 'h-48'}`}>
        <ProductImage src={product.heroImage} alt={mainGuest ?? product.venue} className="h-full w-full object-cover transition-transform duration-500 hover:scale-105" />
        <div aria-hidden className="absolute inset-0 bg-gradient-to-t from-black/60 via-black/15 to-transparent" />
        {mainGuest ? (
          <span className="absolute left-4 top-4 inline-flex items-center gap-2 rounded-full bg-gradient-brand px-4 py-2 text-xs font-black uppercase tracking-wide text-white shadow-brand">
            ★ Hlavní host · {mainGuest}
          </span>
        ) : null}
        <div className="absolute bottom-4 left-4 pr-4">
          <p className="text-xs font-black uppercase text-brand-lime">{product.city}</p>
          <h3 className="mt-1 text-2xl font-black text-white">{mainGuest ?? product.venue}</h3>
          {mainGuest ? <p className="mt-0.5 text-sm font-bold text-white/85">{product.venue} · {product.city}</p> : null}
        </div>
      </div>
      <div className="p-6 md:p-7">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <span className="inline-block rounded-brand bg-brand-cyan/12 px-3 py-2 text-xs font-black uppercase text-brand-cyan">{product.city}</span>
            <h3 className="mt-3 text-2xl font-black text-brand-ink md:text-3xl">{product.place}</h3>
          </div>
          <div className="text-left md:text-right">
            <p className="text-xs font-black uppercase text-slate-500">Cena</p>
            <p className="mt-1 text-2xl font-black text-brand-ink">{product.price.toLocaleString('cs-CZ')} Kč</p>
          </div>
        </div>
        {product.trainingFocus.length > 0 ? (
          <div className="mt-5">
            <p className="text-xs font-black uppercase text-slate-500">Co se naučíš</p>
            <div className="mt-2.5 flex flex-wrap gap-2">
              {product.trainingFocus.map((focus) => (
                <span key={focus} className="rounded-[14px] bg-brand-cyan/10 px-3 py-1.5 text-xs font-black text-brand-cyan">{focus}</span>
              ))}
            </div>
          </div>
        ) : null}
        <div className="mt-5 grid gap-3 sm:grid-cols-2">
          <Info label="Termín" value={product.primaryMeta} />
          <Info label="Kapacita" value={`${product.capacityCurrent}/${product.capacityTotal} míst`} />
        </div>
        <WorkshopCapacityMeter current={product.capacityCurrent} total={product.capacityTotal} />
        <CardMoreInfo className="mt-5">
          <div className="mt-4 rounded-[20px] bg-brand-paper p-4">
            <p className="text-xs font-black uppercase text-slate-500">O workshopu s youtuberem</p>
            <p className="mt-2 text-sm font-bold leading-6 text-brand-ink-soft">{product.description}</p>
          </div>
          {(() => {
            const videos = product.importantInfo.filter((i) => i.label === 'Video trik 1' || i.label === 'Video trik 2');
            if (videos.length === 0) return null;
            return (
              <div className="mt-5 border-t border-black/10 pt-4">
                <p className="text-xs font-black uppercase text-slate-500">Ukázky triků</p>
                <div className="mt-3 grid gap-3">
                  {videos.map((v) => (
                    <div key={v.label}>
                      <p className="mb-1.5 text-xs font-black text-brand-ink-soft">{v.label.replace('Video t', 'T')}</p>
                      <video src={v.value} controls className="w-full rounded-[18px] bg-black" style={{ maxHeight: 260 }} playsInline />
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}
          <p className="mt-4 inline-flex gap-2 text-sm font-bold text-brand-ink"><CheckCircle2 size={18} className="text-brand-cyan" /> QR ticket po zaplacení</p>
          {coaches.length > 0 ? (
            <div className="mt-5 border-t border-black/10 pt-4">
              <p className="text-xs font-black uppercase text-slate-500">Trenéři workshopu</p>
              <div className="mt-3 grid gap-2">
                {coaches.map((coach) => <CoachCompact key={coach.id} name={coach.name} photoUrl={coach.photoUrl} />)}
              </div>
            </div>
          ) : null}
        </CardMoreInfo>
        <Link href="/aplikace" className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-brand bg-gradient-brand px-6 py-4 text-sm font-black text-white shadow-brand-soft transition-transform hover:-translate-y-0.5">
          Stáhnout aplikaci
          <ArrowRight size={18} />
        </Link>
      </div>
    </article>
  );
}

/** Šířka karty v pásu kroužků — bez ní by prohlížeč stahoval fotky přes půl obrazovky. */
const COURSE_PHOTO_SIZES = '(max-width: 639px) 91vw, (max-width: 1279px) 47vw, 360px';

const CoursePublicCard = memo(function CoursePublicCard({ products, delay, picked = false }: { products: ParentProduct[]; delay: number; /** Vybraná na mapě — štítek města ztmavne stejně jako její špendlík. */ picked?: boolean }) {
  void delay;
  const product = products[0];
  const merged = products.length > 1;
  const interestMode = products.some((item) => item.interestMode);
  const scheduleDays = parseScheduleDays(product.primaryMeta);
  const scheduleTime = parseScheduleTime(product.primaryMeta);
  const multiDay = !merged && scheduleDays.length >= 2;
  // Season start = first October date matching any of this card's training days.
  const seasonStart = formatCourseStart(products.map((item) => item.eventDate), products.flatMap((item) => parseScheduleDays(item.primaryMeta)));
  // Zájmový formulář se vyplňuje na „zadní straně" karty — karta se otočí, nenatahuje se.
  const [flipped, setFlipped] = useState(false);
  const [interestDone, setInterestDone] = useState(false);
  // Fotka se rozsvítí, až je stažená — do té doby zůstává čistá plocha, ne šedá šmouha.
  const [photoReady, setPhotoReady] = useState(false);

  const card = (
    <div className={`flex h-full flex-col overflow-hidden rounded-[30px] shadow-brand-soft ${interestMode ? 'border-2 border-amber-400/80 bg-amber-50/70' : 'border border-brand-purple/12 bg-white'}`}>
      <div className="group/photo relative h-[210px] shrink-0 overflow-hidden bg-brand-paper group-data-[quiet]/pick:pointer-events-none">
        <div className={`absolute inset-0 transition-opacity duration-300 ${photoReady ? '' : 'opacity-0'}`}>
          <ProductImage src={product.heroImage} alt={product.venue} sizes={COURSE_PHOTO_SIZES} onReady={() => setPhotoReady(true)} className="h-full w-full object-cover transition-transform duration-700 group-hover/photo:scale-[1.04]" />
          {(() => {
            // Po najetí myší se kruhem odkryje vnitřek tělocvičny — první fotka
            // z galerie, která není venkovní hero. Bez nahraného interiéru se nic neděje.
            const interior = products.flatMap((item) => item.gallery).find((src) => src && src !== product.heroImage);
            if (!interior) return null;
            return (
              <ProductImage
                src={interior}
                alt={`Tělocvična — ${product.venue}`}
                sizes={COURSE_PHOTO_SIZES}
                className="absolute inset-0 h-full w-full object-cover [clip-path:circle(0%_at_82%_78%)] transition-[clip-path] duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover/photo:[clip-path:circle(135%_at_82%_78%)]"
              />
            );
          })()}
          <div aria-hidden className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_bottom,rgba(23,18,32,0)_48%,rgba(23,18,32,0.44)_100%)]" />
        </div>
        <span className={`absolute left-3 top-3 rounded-[16px] px-3 py-2 text-xs font-black uppercase shadow-brand-soft transition-colors duration-300 ${picked ? 'bg-brand-ink text-white' : 'bg-white text-brand-ink'}`}>{product.city}</span>
        {interestMode ? (
          <span className="absolute right-3 top-3 rounded-[16px] bg-amber-400 px-3 py-2 text-xs font-black uppercase text-brand-ink shadow-brand-soft">Sbíráme zájem</span>
        ) : null}
      </div>

      <div className="flex flex-1 flex-col p-5">
        {/* Název místa */}
        <h3 className="text-xl font-black leading-tight text-brand-ink">{product.venue}</h3>

        {/* Město */}
        <p className="mt-2 inline-flex min-w-0 items-center gap-1.5 text-sm font-bold text-brand-ink-soft">
          <MapPin size={16} className="shrink-0 text-brand-pink" />
          <span className="truncate">{product.city}</span>
        </p>

        {/* Termíny — úroveň u každého času */}
        <div className="mt-4 grid gap-2 rounded-[22px] bg-brand-paper p-3 text-sm font-bold text-brand-ink">
          {products.map((item) => {
            const meta = splitCourseMeta(item.primaryMeta);
            const rawLabel = merged ? `${meta.day} · ${meta.time}` : multiDay && scheduleTime ? `${scheduleDays.join(' a ')} · ${scheduleTime}` : item.primaryMeta;
            const timeLabel = rawLabel.replace(/(\d{1,2}[:.]\d{2})\s*-\s*(\d{1,2}[:.]\d{2})/, '$1–$2');
            const badge = skillBadge(item);
            return (
              <span key={item.id} className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 whitespace-nowrap">
                  <CalendarDays size={16} className="shrink-0 text-brand-purple" />
                  {timeLabel}
                </span>
                <span className={`inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-black uppercase tracking-wide md:text-[10px] ${badge.text}`}>
                  <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${badge.dot}`} />
                  {badge.label}
                </span>
              </span>
            );
          })}
          {interestMode || seasonStart ? (
            <span className="inline-flex items-start gap-2 leading-5 text-brand-purple-deep">
              <Clock size={16} className="shrink-0 text-brand-cyan" />
              <span>
                {interestMode ? (
                  <span className="text-amber-600">Otevřeme, až bude dost zájemců</span>
                ) : (
                  <span className="text-brand-cyan">Začínáme {seasonStart}</span>
                )}
              </span>
            </span>
          ) : null}
        </div>

        {/* Vše ostatní (cena, kapacita, trenéři) na detailu produktu */}
        <div className="mt-auto pt-3">
          {interestMode ? (
            interestDone ? (
              <p className="flex items-center gap-2 rounded-[16px] bg-amber-100 px-4 py-3 text-sm font-black text-amber-700">
                <CheckCircle2 size={18} className="shrink-0" />
                Díky! Ozveme se, jakmile kroužek spustíme.
              </p>
            ) : (
              <button
                type="button"
                onClick={() => setFlipped(true)}
                className="group flex w-full items-center justify-between gap-2 rounded-[16px] bg-amber-400 px-4 py-3 text-sm font-black text-brand-ink transition-colors hover:bg-amber-300"
              >
                Mám zájem — nezávazně
                <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[12px] bg-brand-ink text-amber-300 transition-transform group-hover:translate-x-1">
                  <ArrowRight size={16} />
                </span>
              </button>
            )
          ) : (
            <Link
              href={`/krouzky/${product.id}`}
              className="group flex items-center justify-between gap-2 rounded-[16px] bg-brand-paper px-4 py-3 text-sm font-black text-brand-ink transition-colors hover:bg-brand-purple-light"
            >
              Zobrazit více info
              <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[12px] bg-gradient-brand text-white transition-transform group-hover:translate-x-1">
                <ArrowRight size={16} />
              </span>
            </Link>
          )}
        </div>
      </div>
    </div>
  );

  if (!interestMode) return card;

  // Samotné backface-visibility v Safari nestačí: rub s vlastním posouváním je vidět
  // zrcadlově přes líc. Odvrácená strana se proto skryje úplně — přesně ve chvíli,
  // kdy je karta při otáčení hranou (polovina otočení je při téhle křivce za 85 ms).
  const side = '[backface-visibility:hidden] [-webkit-backface-visibility:hidden] [transition:visibility_0s_linear_85ms]';

  return (
    <div className="h-full [perspective:1600px]">
      <div
        className={`relative h-full transition-transform duration-[650ms] ease-[cubic-bezier(0.22,1,0.36,1)] [transform-style:preserve-3d] ${flipped ? '[transform:rotateY(180deg)]' : ''}`}
      >
        <div className={`h-full ${side} ${flipped ? 'invisible' : 'visible'}`}>{card}</div>
        <div className={`absolute inset-0 overflow-auto rounded-[30px] border-2 border-amber-400/80 bg-amber-50 shadow-brand-soft [transform:rotateY(180deg)] ${side} ${flipped ? 'visible' : 'invisible'}`}>
          <div className="flex min-h-full flex-col p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-black uppercase text-amber-600">Sbíráme zájem</p>
                <h3 className="mt-1 text-xl font-black leading-tight text-brand-ink">{product.venue}</h3>
                <p className="mt-1 text-sm font-bold text-brand-ink-soft">{product.primaryMeta}</p>
              </div>
              <button
                type="button"
                onClick={() => setFlipped(false)}
                aria-label="Zpět na kartu"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-white text-brand-ink shadow-brand-soft transition-colors hover:bg-amber-100"
              >
                <X size={18} />
              </button>
            </div>
            <p className="mt-3 text-sm font-bold leading-5 text-brand-ink-soft">Kroužek otevřeme, až se nasbírá dost zájemců. Nech nám nezávazně kontakt.</p>
            <CourseInterestForm
              productId={product.id}
              onDone={() => {
                setInterestDone(true);
                window.setTimeout(() => setFlipped(false), 1500);
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
});

function CourseInterestForm({ productId, onDone }: { productId: string; onDone?: () => void }) {
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inputClass = 'w-full rounded-[14px] border border-amber-300 bg-white px-3.5 py-2.5 text-sm font-bold text-brand-ink placeholder:font-bold placeholder:text-slate-400 focus:border-amber-500 focus:outline-none';

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      await registerProductInterest({ productId, firstName: firstName.trim(), lastName: lastName.trim(), email: email.trim(), phone: phone.trim() });
      trackEvent('Lead', { content_ids: [productId], content_type: 'product' });
      setDone(true);
      onDone?.();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : 'Zájem se nepodařilo odeslat.');
    } finally {
      setSending(false);
    }
  }

  if (done) {
    return (
      <p className="mt-3 flex items-center gap-2 rounded-[16px] bg-amber-100 px-4 py-3 text-sm font-black text-amber-700">
        <CheckCircle2 size={18} className="shrink-0" />
        Díky! Ozveme se, jakmile kroužek spustíme.
      </p>
    );
  }

  return (
    <form onSubmit={submit} className="mt-3 grid gap-2.5">
      <div className="grid grid-cols-2 gap-2.5">
        <input className={inputClass} value={firstName} onChange={(event) => setFirstName(event.target.value)} placeholder="Jméno" autoComplete="given-name" required />
        <input className={inputClass} value={lastName} onChange={(event) => setLastName(event.target.value)} placeholder="Příjmení" autoComplete="family-name" required />
      </div>
      <input className={inputClass} type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="E-mail" autoComplete="email" required />
      <input className={inputClass} type="tel" value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="Telefon" autoComplete="tel" required />
      {error ? <p className="text-xs font-black text-brand-pink">{error}</p> : null}
      <button
        type="submit"
        disabled={sending}
        className="inline-flex w-full items-center justify-center gap-2 rounded-[16px] bg-gradient-to-r from-amber-400 to-amber-500 px-4 py-3 text-sm font-black text-brand-ink shadow-brand-soft transition-transform hover:-translate-y-0.5 disabled:opacity-60"
      >
        {sending ? 'Odesílám…' : 'Odeslat zájem'}
      </button>
      <p className="text-center text-[12.5px] font-bold leading-[18px] text-slate-600 md:text-[11px] md:leading-4 md:text-slate-500">Nezávazné — jen ti dáme vědět, až kroužek otevřeme.</p>
    </form>
  );
}

// Fotky z webu (`/courses/…`), ze Supabase úložiště a z API jdou přes optimalizaci
// Next.js: prohlížeč dostane velikost podle místa na stránce a načítá je až
// při doscrollování. Cokoli jiného (cizí doména, data: URL) zůstává obyčejné <img>.
const OPTIMIZABLE_IMAGE = /^(\/(?!\/)|https:\/\/[a-z0-9-]+\.supabase\.co\/|https:\/\/server-psi-ochre-40\.vercel\.app\/)/i;

function ProductImage({ src, alt, className, sizes = '(max-width: 768px) 100vw, 50vw', onReady }: { src: string; alt: string; className: string; sizes?: string; /** Fotka je stažená, nebo se stáhnout nedá. */ onReady?: () => void }) {
  if (!src) return null;
  if (!OPTIMIZABLE_IMAGE.test(src) || /\.svg(\?|$)/i.test(src)) {
    return <img src={src} alt={alt} className={className} loading="lazy" decoding="async" onLoad={onReady} onError={onReady} />;
  }
  return <Image src={src} alt={alt} width={1200} height={800} sizes={sizes} className={className} onLoad={onReady} onError={onReady} />;
}

function CoachCompact({ name, photoUrl }: { name: string; photoUrl: string }) {
  return (
    <div className="flex items-center gap-3 rounded-brand bg-brand-paper p-3">
      <ProductImage src={photoUrl} alt={name} sizes="40px" className="h-10 w-10 rounded-brand bg-white object-contain p-1.5" />
      <div className="min-w-0">
        <p className="truncate text-sm font-black text-brand-ink">{name}</p>
        <p className="mt-0.5 text-xs font-bold text-brand-ink-soft">Trenér</p>
      </div>
    </div>
  );
}

function WorkshopCapacityMeter({ current, total }: { current: number; total: number }) {
  const percent = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
  const remaining = Math.max(0, total - current);

  return (
    <div className="mt-4 rounded-brand bg-brand-paper p-3">
      <div className="flex items-center justify-between gap-3 text-xs font-black">
        <span className="text-brand-ink">Aktuálně {current}/{total}</span>
        <span className="text-brand-cyan">{remaining} volných míst</span>
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-white">
        <div className="h-full rounded-full bg-brand-cyan" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

function CourseCapacityMeter({ current, total }: { current: number; total: number }) {
  const percent = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
  const remaining = Math.max(0, total - current);

  return (
    <div className="mt-4 rounded-[22px] bg-brand-paper p-3">
      <div className="flex items-center justify-between gap-3 text-xs font-black">
        <span className="text-brand-ink">{current}/{total} dětí</span>
        <span className="text-brand-cyan">{remaining} volných míst</span>
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-white">
        <div className="h-full rounded-full bg-brand-cyan" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-brand bg-brand-paper p-4">
      <p className="text-xs font-black uppercase text-slate-500">{label}</p>
      <p className="mt-1 text-sm font-black text-brand-ink">{value}</p>
    </div>
  );
}

function Stat({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <div className="flex items-start gap-3 rounded-brand bg-brand-paper p-3">
      <span className="mt-0.5 text-brand-cyan">{icon}</span>
      <div>
        <p className="text-xs font-black uppercase text-slate-500">{label}</p>
        <p className="mt-0.5 text-sm font-black text-brand-ink">{value}</p>
      </div>
    </div>
  );
}

function splitCourseMeta(primaryMeta: string) {
  // Non-greedy day so "Pátek 18:00 - 19:00" splits into day="Pátek" and
  // time="18:00 - 19:00" (greedy .* wrongly put "Pátek 18:00 -" into the day).
  const match = primaryMeta.match(/^(.*?)\s+(\d{1,2}:\d{2}.*)$/);
  return match ? { day: match[1].trim(), time: match[2].trim() } : { day: primaryMeta, time: primaryMeta };
}

