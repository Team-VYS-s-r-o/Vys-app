import { CampGuide } from '@/components/camp-guide';
import { CampCta, CampDay, CampDifferences, CampHero, CampOffer } from '@/components/camp-sections';

export const metadata = {
  title: 'Příměstské parkour tábory pro děti',
  description:
    'Příměstské parkour tábory pro děti s certifikovanými trenéry, programem, jídlem a digitálními dokumenty pro rodiče. Léto plné pohybu s Team VYS.',
  alternates: { canonical: '/tabory' },
  openGraph: {
    title: 'Příměstské parkour tábory pro děti · Team VYS',
    description:
      'Příměstské parkour tábory s certifikovanými trenéry, programem, jídlem a digitálními dokumenty pro rodiče.',
    url: '/tabory',
    type: 'website',
    locale: 'cs_CZ',
    images: [{ url: '/cats/tabor.png', alt: 'Příměstské parkour tábory — Team VYS' }],
  },
};

export default function CampsPage() {
  return (
    <div className="bg-[#0B0B10] text-white">
      {/* Nadpis přes video z minulého tábora */}
      <CampHero />

      {/* Město, mapa, termíny a podrobnosti — nebo „připravujeme" */}
      <CampOffer />

      {/* Den na táboře — každou část dne jde rozkliknout */}
      <section className="section-shell pb-20 md:pb-32">
        <h2 className="text-3xl font-black tracking-tight text-white md:text-6xl">Den na táboře</h2>
        <p className="mt-3 max-w-xl text-base font-medium leading-7 text-white/70 md:text-lg">Ráno dítě přivedeš, odpoledne si ho vyzvedneš. Klepni na část dne a uvidíš, co se v ní děje.</p>
        <div className="mt-10 md:mt-14">
          <CampDay />
        </div>
      </section>

      {/* Čím jsme jiní */}
      <section className="section-shell pb-20 md:pb-32">
        <h2 className="text-3xl font-black tracking-tight text-white md:text-6xl">Čím jsme jiní</h2>
        <div className="mt-10 md:mt-14">
          <CampDifferences />
        </div>
      </section>

      {/* Video návod: jak koupit turnus v aplikaci */}
      <CampGuide />

      <CampCta />
    </div>
  );
}
