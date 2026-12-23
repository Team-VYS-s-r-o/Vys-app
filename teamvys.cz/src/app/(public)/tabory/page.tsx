import { CampCta, CampDay, CampDifferences, CampHero, CampIncluded, CampOffer } from '@/components/camp-sections';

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
      {/* Nadpis a video z minulého tábora */}
      <CampHero />

      {/* Karta pro každé místo s termíny, nebo „připravujeme" */}
      <CampOffer />

      {/* Co je v ceně — velký jezdící pás */}
      <section className="pb-20 md:pb-32">
        <div className="section-shell">
          <h2 className="text-3xl font-black tracking-tight text-white md:text-6xl">V ceně je všechno</h2>
          <p className="mt-3 max-w-xl text-base font-medium leading-7 text-white/70 md:text-lg">Žádné příplatky na místě.</p>
        </div>
        <div className="mt-10 md:mt-14">
          <CampIncluded />
        </div>
      </section>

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

      <CampCta />
    </div>
  );
}
