'use client';

import { AppGuide, PASS_GUIDE_STEPS, type GuideStep } from '@/components/app-guide';
import { useAdminCreatedProducts } from '@/lib/admin-created-products';

/**
 * Video návod „Jak koupit turnus" na stránce Tábory: pět kroků a u každého krátký záznam
 * z aplikace v telefonu. První dva kroky (účet, dítě) jsou stejné jako u permanentky,
 * zbylé tři jsou natočené pro tábor: `REAL=1 node guide-videos.mjs t3|t4|t5`
 * v `scripts/demo-shots/` repa aplikacevys.cz. V záběrech je skutečná nabídka a vymyšlené dítě.
 * Když se změní cena nebo dokumenty tábora, záběry přetočit.
 *
 * Bez ikon u kroků: na stránce Tábory David ikony u položek nechce, stačí číslo.
 */
const CAMP_GUIDE_STEPS: GuideStep[] = [
  {
    ...PASS_GUIDE_STEPS[0],
    icon: null,
    text: (
      <>
        Otevři aplikaci v prohlížeči, nebo si ji stáhni do telefonu. Klepni na <strong className="text-white">Zaregistrovat</strong> a vyber
        roli <strong className="text-white">Rodič</strong>. Na e-mail ti přijde kód, kterým účet potvrdíš.
      </>
    ),
  },
  {
    ...PASS_GUIDE_STEPS[1],
    icon: null,
    text: (
      <>
        V záložce <strong className="text-white">Děti</strong> klepni na Přidat a vyplň jméno a datum narození. Tyhle údaje se pak samy
        propíšou do přihlášky.
      </>
    ),
  },
  {
    icon: null,
    title: 'Vyber turnus a zaplať',
    text: (
      <>
        V záložce <strong className="text-white">Platby</strong> otevři <strong className="text-white">Tábory</strong> a u turnusu klepni na{' '}
        <strong className="text-white">Koupit</strong>. Přihláška je předvyplněná, stačí ji zkontrolovat a podepsat jménem. Pak zaplatíš
        kartou.
      </>
    ),
    video: '/navod/tabor-3.mp4',
    poster: '/navod/tabor-3.webp',
    alt: 'Záložka Platby: turnus tábora, tlačítko Koupit a předvyplněná přihláška',
    tone: '#f8f7fc',
    seconds: 13,
  },
  {
    icon: null,
    title: 'Doplň dokumenty',
    text: (
      <>
        Po zaplacení máš u dítěte vstupenku. Klepni na <strong className="text-white">Doplnit</strong>, vyplň zdravotní dotazník a nahraj
        podepsané prohlášení k odchodu dítěte a lékům. Nemusí to být hned, aplikace ti to včas připomene.
      </>
    ),
    video: '/navod/tabor-4.mp4',
    poster: '/navod/tabor-4.webp',
    alt: 'Vstupenka na tábor: dva dokumenty, které zbývá doplnit',
    tone: '#f8f7fc',
    seconds: 6.2,
  },
  {
    icon: null,
    title: 'První den ukaž vstupenku',
    text: (
      <>
        Jakmile jsou dokumenty hotové, na vstupence se objeví QR kód. První den tábora klepneš na{' '}
        <strong className="text-white">Ukázat QR</strong> a trenér si ho načte.
      </>
    ),
    video: '/navod/tabor-5.mp4',
    poster: '/navod/tabor-5.webp',
    alt: 'Vstupenka na tábor s QR kódem',
    tone: '#f8f7fc',
    seconds: 6,
  },
];

export function CampGuide() {
  // Bez vypsaného turnusu není co kupovat, návod by jen mátl.
  const { products } = useAdminCreatedProducts();
  if (!products.some((product) => product.type === 'Tabor')) return null;
  return <AppGuide id="navod-tabor" steps={CAMP_GUIDE_STEPS} title="Jak koupit turnus" subtitle="Od registrace po vstupenku v pěti krocích. Celé to zabere pár minut." />;
}
