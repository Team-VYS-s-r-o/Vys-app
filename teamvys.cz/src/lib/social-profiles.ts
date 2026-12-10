/**
 * Profily Team VYS na sociálních sítích — jediné místo, odkud je bere patička,
 * stránka Kontakty i strukturovaná data pro Google (`sameAs` v layoutu).
 */
export type SocialNetwork = 'facebook' | 'instagram' | 'tiktok' | 'youtube';

export type SocialProfile = {
  network: SocialNetwork;
  /** Název sítě, jak ho ukazujeme na webu. */
  label: string;
  /** Jméno účtu, pod kterým nás lidé najdou přímo v aplikaci sítě. */
  handle: string;
  /** Pro popisek odkazu „Team VYS na …". */
  onNetwork: string;
  href: string;
};

export const socialProfiles: SocialProfile[] = [
  { network: 'facebook', label: 'Facebook', handle: 'Team VYS', onNetwork: 'Facebooku', href: 'https://www.facebook.com/teamVYS' },
  { network: 'instagram', label: 'Instagram', handle: '@teamvys', onNetwork: 'Instagramu', href: 'https://www.instagram.com/teamvys/' },
  { network: 'tiktok', label: 'TikTok', handle: '@teamvys.cz', onNetwork: 'TikToku', href: 'https://www.tiktok.com/@teamvys.cz' },
  { network: 'youtube', label: 'YouTube', handle: '@teamvys', onNetwork: 'YouTube', href: 'https://www.youtube.com/@teamvys' },
];
