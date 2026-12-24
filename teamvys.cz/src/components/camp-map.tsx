'use client';

import { useEffect, useRef } from 'react';
import type { LatLngBounds, Map as LeafletMap, Marker } from 'leaflet';
import 'leaflet/dist/leaflet.css';

/**
 * Mapa všech táborů na stránce Tábory. Dva pohledy:
 * - `all`: všechna města najednou (výchozí, když je měst víc),
 * - `place`: přiblížení ke škole vybraného města.
 * Mapa je světlá, stejně jako mapa kroužků — tmavě přebarvená nešla přečíst (David 24. 12. 2026:
 * „to nejde vidět, jak je ta mapa tak tmavá"). Vybrané město je tmavé, ostatní bílá.
 * Město se dvěma a více turnusy má číslo u loga a pod jménem „2 turnusy".
 * Klik na město ho vybere — o přepnutí pohledu rozhoduje rodič.
 *
 * Město, kde se tábor teprve chystá (`planned`), je na mapě jen jako tichý štítek bez loga
 * s nápisem „Připravujeme" (na telefonu jen jméno, nápis nahrazuje věta pod mapou).
 * Nejde vybrat a nemá turnusy — logo kočky znamená „sem se dá přihlásit".
 *
 * Na telefonu mapa nejde posouvat jedním prstem, ať nechytá posun stránky (stejně jako mapa kroužků).
 */

export type CampPin = {
  key: string;
  city: string;
  venue: string;
  lat: number;
  lng: number;
  /** Řádek pod jménem: termín, počet turnusů, nebo „Obsazeno". */
  note: string;
  /** Počet turnusů — od dvou se ukáže číslem u loga. */
  count: number;
  /** Tábor se tu teprve chystá: štítek bez loga, nejde vybrat. */
  planned?: boolean;
};

export type CampMapMode = 'all' | 'place';

// Kam od bodu štítek odstoupí, ať se štítky blízkých měst nepřekrývají. Štítek tábora je vyšší než štítek
// kroužku (má pod jménem termín), proto se střed Moravy rozestupuje do stran: Šumperk a Prostějov vlevo,
// Jeseník a Olomouc vpravo, Vyškov dolů. Neznámé město = nahoru.
type PinDir = 'top' | 'bottom' | 'left' | 'right';
const PIN_DIR: Record<string, PinDir> = {
  blansko: 'left',
  brandys: 'top',
  jesenik: 'right',
  olomouc: 'right',
  prostejov: 'left',
  sumperk: 'left',
  vyskov: 'bottom',
};

function plain(value: string) {
  return value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]/g, '');
}

function pinDir(city: string): PinDir {
  const key = plain(city);
  const match = Object.keys(PIN_DIR).find((name) => key.startsWith(name));
  return match ? PIN_DIR[match] : 'top';
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] ?? ch));
}

const PIN_CSS = `
.camp-map.leaflet-container { background: #F4F1FA; font-family: inherit; }
/* Světlé dlaždice jako na mapě kroužků, jen trochu ztlumené barvy. Tmavě přebarvenou mapu nevracet — nešla přečíst. */
.camp-map .leaflet-tile-pane { filter: saturate(0.55) contrast(0.96) brightness(1.04); }
/* Mezi celými stupni přiblížení svítily na švech dlaždic čáry. Průhledný obrys je srovná. */
.camp-map .leaflet-tile { outline: 1px solid transparent; }
/* Odsazený od kraje, ať ho zaoblený roh mapy neuřízne. */
.camp-map .leaflet-control-attribution { margin: 0 14px 9px 0; background: rgba(255,255,255,0.82); color: rgba(23,18,32,0.78); font-size: 11px; line-height: 1.4; padding: 2px 7px; border-radius: 8px; }
.camp-map .leaflet-control-attribution a { color: #171220; }
.cp-anchor { background: none; border: 0; }
.cp { position: absolute; left: 0; top: 0; cursor: pointer; }
.cp--top { transform: translate(-50%, calc(-100% - 9px)); }
.cp--bottom { transform: translate(-50%, 9px); }
.cp--left { transform: translate(calc(-100% - 9px), -50%); }
.cp--right { transform: translate(9px, -50%); }
.cp__in { animation: cp-in 0.5s cubic-bezier(0.22, 1, 0.36, 1) both; animation-delay: var(--d, 0ms); }
.cp__body { position: relative; isolation: isolate; display: flex; align-items: center; gap: 8px; padding: 5px 10px; border-radius: 18px; background: #fff; color: #171220; white-space: nowrap; box-shadow: 0 8px 22px rgba(23,18,32,0.2), 0 0 0 1px rgba(23,18,32,0.08); transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), background-color 0.2s ease, color 0.2s ease, box-shadow 0.2s ease; }
.cp__body::after { content: ''; position: absolute; width: 12px; height: 12px; border-radius: 3px; background: inherit; z-index: -1; }
.cp--top .cp__body::after { left: 50%; bottom: -5px; transform: translateX(-50%) rotate(45deg); }
.cp--bottom .cp__body::after { left: 50%; top: -5px; transform: translateX(-50%) rotate(45deg); }
.cp--left .cp__body::after { right: -5px; top: 50%; transform: translateY(-50%) rotate(45deg); }
.cp--right .cp__body::after { left: -5px; top: 50%; transform: translateY(-50%) rotate(45deg); }
.cp--top .cp__body { transform-origin: 50% 100%; }
.cp--bottom .cp__body { transform-origin: 50% 0%; }
.cp--left .cp__body { transform-origin: 100% 50%; }
.cp--right .cp__body { transform-origin: 0% 50%; }
.cp__logo { position: relative; display: grid; place-items: center; width: 30px; height: 30px; border-radius: 999px; background: #F1ECFA; flex-shrink: 0; }
/* Kočka má hlavu vlevo a ocas vpravo: aby v kolečku nevypadala posunutá doleva, sedí o kousek vpravo a níž. */
.cp__logo img { display: block; width: 22px; height: 22px; object-fit: contain; transform: translate(1.5px, 0.5px); }
.cp__badge { position: absolute; right: -6px; top: -5px; display: grid; place-items: center; min-width: 17px; height: 17px; padding: 0 4px; box-sizing: border-box; border-radius: 999px; background: #F12BB3; color: #fff; font-size: 11px; font-weight: 900; line-height: 1; font-variant-numeric: tabular-nums; box-shadow: 0 0 0 2px #fff; }
.cp__text { display: flex; flex-direction: column; line-height: 1.15; }
.cp__city, .cp__venue { font-size: 13.5px; font-weight: 800; }
.cp__venue { display: none; }
.cp__note { margin-top: 2px; font-size: 12px; font-weight: 700; color: rgba(23,18,32,0.68); }
.cp.is-active .cp__body { background: #171220; color: #fff; box-shadow: 0 0 0 3px rgba(241,43,179,0.75), 0 14px 30px rgba(23,18,32,0.38); }
.cp.is-active .cp__logo { background: #fff; }
.cp.is-active .cp__note { color: rgba(255,255,255,0.78); }
.cp.is-active .cp__badge { box-shadow: 0 0 0 2px #171220; }
/* Město, kde se tábor chystá: bez loga, tišší, nedá se na něj kliknout. */
.cp.is-planned { cursor: default; }
.cp.is-planned .cp__body { padding: 4px 11px 5px; border-radius: 13px; background: rgba(255,255,255,0.9); box-shadow: 0 4px 12px rgba(23,18,32,0.12), 0 0 0 1px rgba(23,18,32,0.08); }
.cp.is-planned .cp__text { line-height: 1.1; }
.cp.is-planned .cp__city { font-weight: 700; color: rgba(23,18,32,0.86); }
.cp.is-planned .cp__note { margin-top: 1px; font-weight: 600; color: rgba(23,18,32,0.66); }
/* Přiblíženo ke škole: štítek vybraného města říká školu, město je vidět na mapě i na kartě.
   Stojí vždy nad bodem — do strany odstupuje jen v přehledu, kde by se štítky měst překrývaly. */
.camp-map.is-place .cp.is-active .cp__city { display: none; }
.camp-map.is-place .cp.is-active .cp__venue { display: block; }
.camp-map.is-place .cp.is-active { transform: translate(-50%, calc(-100% - 9px)); }
.camp-map.is-place .cp.is-active .cp__body { transform-origin: 50% 100%; }
.camp-map.is-place .cp.is-active .cp__body::after { left: 50%; right: auto; top: auto; bottom: -5px; transform: translateX(-50%) rotate(45deg); }
@media (hover: hover) and (pointer: fine) {
  .cp:not(.is-planned):hover .cp__body { transform: scale(1.05); }
}
@keyframes cp-in { from { opacity: 0; transform: translateY(10px) scale(0.92); } to { opacity: 1; transform: none; } }
/* Telefon: celá Morava na úzké mapě — menší štítky, termín jen u vybraného města. */
@media (max-width: 640px) {
  .cp__body { padding: 4px 8px; gap: 6px; border-radius: 15px; }
  .cp__logo { width: 24px; height: 24px; }
  .cp__logo img { width: 18px; height: 18px; transform: translate(1.2px, 0.4px); }
  .cp__badge { right: -5px; top: -5px; min-width: 15px; height: 15px; font-size: 10px; }
  .cp__city, .cp__venue { font-size: 12.5px; }
  .cp:not(.is-active) .cp__note { display: none; }
  /* Chystaná města jen jménem — šest dvouřádkových štítků se na úzkou mapu nevejde.
     Že se chystají, říká na telefonu věta pod mapou (viz CampPlaces). */
  .cp.is-planned .cp__body { padding: 4px 10px; border-radius: 12px; }
  .cp__body::after { width: 10px; height: 10px; }
  .cp--top .cp__body::after { bottom: -4px; }
  .cp--bottom .cp__body::after { top: -4px; }
  .cp--left .cp__body::after { right: -4px; }
  .cp--right .cp__body::after { left: -4px; }
  .camp-map.is-place .cp.is-active .cp__body::after { left: 50%; bottom: -4px; }
}
@media (prefers-reduced-motion: reduce) {
  .cp__in { animation: none; }
  .cp__body { transition: none; }
}
`;

export function CampMap({
  pins,
  activeKey,
  mode,
  onPick,
  reduced,
  recenter,
}: {
  pins: CampPin[];
  activeKey: string | null;
  mode: CampMapMode;
  onPick: (key: string) => void;
  /** Číslo, které rodič zvedne, když má mapa výřez srovnat znovu (uživatel ji mezitím odtáhl). */
  recenter: number;
  /** Omezený pohyb: mapa mezi městy nepřelétá, rovnou přeskočí. */
  reduced: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const boundsRef = useRef<LatLngBounds | null>(null);
  const markersRef = useRef(new Map<string, { marker: Marker; el: HTMLElement | null }>());
  const pickRef = useRef(onPick);
  pickRef.current = onPick;
  const pinsRef = useRef(pins);
  pinsRef.current = pins;
  const stateRef = useRef({ activeKey, mode, reduced });
  stateRef.current = { activeKey, mode, reduced };

  /** Zvýrazní vybrané město a nastaví výřez podle pohledu. */
  const sync = (animate: boolean) => {
    const map = mapRef.current;
    const bounds = boundsRef.current;
    const container = containerRef.current;
    if (!map || !bounds || !container) return;
    const { activeKey: key, mode: view, reduced: still } = stateRef.current;
    const active = pinsRef.current.find((pin) => pin.key === key);
    const place = view === 'place' && Boolean(active);

    container.classList.toggle('is-place', place);
    for (const [pinKey, entry] of markersRef.current) {
      const on = pinKey === key;
      entry.el?.classList.toggle('is-active', on);
      entry.marker.setZIndexOffset(on ? 1000 : 0);
    }

    const fly = animate && !still;
    const narrow = container.clientWidth < 420;
    if (place && active) {
      // Škola doprostřed; štítek stojí nad ní, adresa je dole a tlačítko přehledu nahoře.
      if (fly) map.flyTo([active.lat, active.lng], 15, { duration: 0.9 });
      else map.setView([active.lat, active.lng], 15, { animate: false });
    } else {
      // Štítky odstupují od bodu do stran, proto víc místa hlavně vpravo a nahoře. Vlevo stačí půlka štítku:
      // nejzápadnější město (Brandýs) má štítek nad bodem, a bez něj je Morava tak úzká, že kraje mapy nehrozí.
      const options = narrow
        ? { paddingTopLeft: [88, 92] as [number, number], paddingBottomRight: [126, 60] as [number, number], maxZoom: 12 }
        : { paddingTopLeft: [92, 96] as [number, number], paddingBottomRight: [140, 84] as [number, number], maxZoom: 12 };
      if (fly) map.flyToBounds(bounds, { ...options, duration: 0.9 });
      else map.fitBounds(bounds, { ...options, animate: false });
    }
  };

  const pinsKey = pins.map((pin) => `${pin.key}:${pin.lat}:${pin.lng}:${pin.count}:${pin.note}:${pin.planned ? 1 : 0}`).join('|');

  useEffect(() => {
    const container = containerRef.current;
    if (!container || pinsRef.current.length === 0) return undefined;
    let cancelled = false;
    let resizeObserver: ResizeObserver | null = null;
    let zoomTimer: ReturnType<typeof setTimeout> | null = null;
    let frame = 0;
    const markers = markersRef.current;

    (async () => {
      const L = (await import('leaflet')).default;
      if (cancelled || mapRef.current) return;

      const coarse = window.matchMedia('(pointer: coarse)').matches;
      const map = L.map(container, {
        zoomControl: false,
        attributionControl: true,
        // Jedním prstem se posouvá stránka, mapa reaguje až na dva prsty.
        dragging: !coarse,
        touchZoom: true,
        keyboard: false,
        scrollWheelZoom: false,
        zoomSnap: 0.25,
        zoomDelta: 0.5,
        minZoom: 6,
        maxZoom: 17,
      });
      mapRef.current = map;
      if (coarse) container.style.touchAction = 'pan-y';

      // Standardní OSM jako jediné popisuje česká města česky. Zálohy: OSM France, Esri.
      const osmLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
        maxNativeZoom: 19,
        maxZoom: 19,
        referrerPolicy: 'strict-origin-when-cross-origin',
      }).addTo(map);
      let tileErrors = 0;
      let switched = false;
      const switchTiles = (url: string, attribution: string, subdomains?: string) => {
        if (switched) return;
        switched = true;
        map.removeLayer(osmLayer);
        L.tileLayer(url, { attribution, maxNativeZoom: 18, maxZoom: 19, ...(subdomains ? { subdomains } : {}) }).addTo(map);
      };
      osmLayer.on('tileerror', () => {
        tileErrors += 1;
        if (tileErrors < 4) return;
        switchTiles('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', 'Esri &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>');
      });
      // Prohlížeč bez hlavičky Referer dostane od OSM obrázek „Access blocked" s HTTP 200 —
      // chybu dlaždice to nevyvolá. Zablokovaná odpověď nese `cache-control: no-cache`.
      fetch('https://tile.openstreetmap.org/6/34/21.png', { referrerPolicy: 'strict-origin-when-cross-origin' })
        .then((response) => {
          if (cancelled) return;
          if (!response.ok || /no-cache/i.test(response.headers.get('cache-control') ?? '')) {
            switchTiles('https://{s}.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png', '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>', 'abc');
          }
        })
        .catch(() => undefined);

      const bounds = L.latLngBounds([]);
      const labels = new Map<string, string>();
      markers.clear();
      // Od západu na východ — štítky se objeví ve vlně přes mapu.
      const ordered = [...pinsRef.current].sort((a, b) => a.lng - b.lng);
      ordered.forEach((pin, index) => {
        bounds.extend([pin.lat, pin.lng]);
        const delay = 100 + index * 60;
        if (pin.planned) {
          const icon = L.divIcon({
            className: 'cp-anchor',
            iconSize: [0, 0],
            html: `<div class="cp cp--${pinDir(pin.city)} is-planned" style="--d:${delay}ms"><div class="cp__in"><div class="cp__body"><span class="cp__text"><span class="cp__city">${escapeHtml(pin.city)}</span><span class="cp__note">${escapeHtml(pin.note)}</span></span></div></div></div>`,
          });
          // Jen popisek: nereaguje na myš ani na klávesnici a leží pod městy, kam se dá přihlásit.
          L.marker([pin.lat, pin.lng], { icon, interactive: false, keyboard: false, zIndexOffset: -500 }).addTo(map);
          return;
        }
        const icon = L.divIcon({
          className: 'cp-anchor',
          iconSize: [0, 0],
          html: `<div class="cp cp--${pinDir(pin.city)}" data-place="${escapeHtml(pin.key)}" style="--d:${delay}ms"><div class="cp__in"><div class="cp__body"><span class="cp__logo"><img src="/vys-logo-pin.webp" alt="" width="24" height="24" decoding="async" />${pin.count > 1 ? `<span class="cp__badge">${pin.count}</span>` : ''}</span><span class="cp__text"><span class="cp__city">${escapeHtml(pin.city)}</span><span class="cp__venue">${escapeHtml(pin.venue)}</span><span class="cp__note">${escapeHtml(pin.note)}</span></span></div></div></div>`,
        });
        // Bez `title`: systémová bublina při najetí myší zakrývala jméno města. Popis pro čtečky se dává níž.
        const marker = L.marker([pin.lat, pin.lng], { icon, riseOnHover: true }).addTo(map);
        labels.set(pin.key, `${pin.city}, ${pin.venue}, ${pin.note}`);
        marker.on('click', () => {
          // Dvojklik na město nesmí mapu přiblížit jinam, než kam ji posílá výběr.
          map.doubleClickZoom.disable();
          if (zoomTimer) clearTimeout(zoomTimer);
          zoomTimer = setTimeout(() => map.doubleClickZoom.enable(), 700);
          pickRef.current(pin.key);
        });
        markers.set(pin.key, { marker, el: null });
      });
      boundsRef.current = bounds;

      sync(false);
      // Leaflet vloží štítky do stránky až s prvním nastavením výřezu — proto se sbírají až tady.
      container.querySelectorAll<HTMLElement>('.cp[data-place]').forEach((element) => {
        const key = element.dataset.place;
        const entry = key ? markers.get(key) : undefined;
        if (!key || !entry) return;
        entry.el = element;
        const anchor = element.closest<HTMLElement>('.cp-anchor');
        const label = labels.get(key);
        if (anchor && label) anchor.setAttribute('aria-label', label);
        // Leaflet pustí na město tabulátor, ale Enter na něm neudělá nic.
        anchor?.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) pickRef.current(key);
        });
      });
      sync(false);

      // Mapa jen pro okolí táborů — nejde odjet na druhý konec Evropy.
      const sw = bounds.getSouthWest();
      const ne = bounds.getNorthEast();
      map.setMaxBounds(L.latLngBounds([sw.lat - 1.2, sw.lng - 2], [ne.lat + 1.2, ne.lng + 2]));
      map.options.maxBoundsViscosity = 1.0;

      // Kontejner se často doměří až po prvním vykreslení — po usazení přepočítat.
      frame = requestAnimationFrame(() => {
        map.invalidateSize();
        sync(false);
      });
      if (typeof ResizeObserver !== 'undefined') {
        let width = container.clientWidth;
        let height = container.clientHeight;
        resizeObserver = new ResizeObserver(() => {
          if (container.clientWidth === width && container.clientHeight === height) return;
          width = container.clientWidth;
          height = container.clientHeight;
          map.invalidateSize();
          sync(false);
        });
        resizeObserver.observe(container);
      }
    })();

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      if (zoomTimer) clearTimeout(zoomTimer);
      resizeObserver?.disconnect();
      markers.clear();
      boundsRef.current = null;
      mapRef.current?.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinsKey]);

  // Jiné město nebo jiný pohled: mapa tam doletí.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    sync(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, mode, recenter]);

  return (
    <>
      <style>{PIN_CSS}</style>
      <div ref={containerRef} role="group" aria-label="Mapa měst, kde se konají tábory" className="camp-map absolute inset-0 z-0" />
    </>
  );
}
