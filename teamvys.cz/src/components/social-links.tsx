import { Facebook, Instagram, Youtube } from 'lucide-react';

import { socialProfiles, type SocialNetwork } from '@/lib/social-profiles';

type IconProps = { size?: number; className?: string };

/** TikTok v lucide není — obrys noty kreslený stejně jako ostatní ikony (24×24, tah 2). */
function TikTokIcon({ size = 24, className }: IconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M21 7.917v4.034a9.948 9.948 0 0 1 -5 -1.951v4.5a6.5 6.5 0 1 1 -8 -6.326v4.326a2.5 2.5 0 1 0 4 2v-11.5h4.083a6.005 6.005 0 0 0 4.917 4.917z" />
    </svg>
  );
}

export function SocialIcon({ network, size = 18, className }: IconProps & { network: SocialNetwork }) {
  if (network === 'facebook') return <Facebook size={size} className={className} aria-hidden="true" />;
  if (network === 'instagram') return <Instagram size={size} className={className} aria-hidden="true" />;
  if (network === 'youtube') return <Youtube size={size} className={className} aria-hidden="true" />;
  return <TikTokIcon size={size} className={className} />;
}

/** Řada ikon do patičky — stejné dlaždice jako telefonní linky vedle. */
export function SocialIconLinks({ className = '' }: { className?: string }) {
  return (
    <ul aria-label="Team VYS na sociálních sítích" className={`flex flex-wrap gap-2 ${className}`}>
      {socialProfiles.map((profile) => (
        <li key={profile.network}>
          <a
            href={profile.href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Team VYS na ${profile.onNetwork}`}
            title={`${profile.label} · ${profile.handle}`}
            className="grid h-11 w-11 place-items-center rounded-xl border border-white/10 bg-white/[0.04] text-white/70 transition-[color,border-color,transform] duration-200 hover:-translate-y-0.5 hover:border-brand-purple/50 hover:text-white"
          >
            <SocialIcon network={profile.network} size={18} />
          </a>
        </li>
      ))}
    </ul>
  );
}
