# Fotky měst u táborů (`public/mesta/`)

Každá fotka tady musí mít licenci, která dovoluje použití na webu firmy. U licencí
CC BY a CC BY-SA je povinné uvést autora a licenci; stránka to dělá sama z údajů
v `src/components/camp-turnus.tsx` (`CITY_VISUALS`).

| Soubor | Co je na fotce | Autor | Licence | Zdroj | Úprava |
|---|---|---|---|---|---|
| `prostejov.jpg` | Věž Nové radnice v Prostějově | Teriii14 | CC BY-SA 4.0 | https://commons.wikimedia.org/wiki/File:Prost%C4%9Bjov_-_radnice.jpg | zmenšeno na šířku 1920 px, na stránce oříznuto |
| `brandys.jpg` | Zámek v Brandýse nad Labem | SchiDD | CC BY-SA 4.0 | https://commons.wikimedia.org/wiki/File:Brandeis-Schloss2.jpg | zmenšeno na šířku 1920 px, na stránce oříznuto |
| `jesenik.jpg` | Radnice na Masarykově náměstí v Jeseníku | Ajemmirek | CC BY-SA 4.0 | https://commons.wikimedia.org/wiki/File:Jesen%C3%ADk-radnice.JPG | zmenšeno na šířku 1920 px, na stránce oříznuto |
| `olomouc.jpg` | Radnice na Horním náměstí v Olomouci | Scotch Mist | CC BY-SA 4.0 | https://commons.wikimedia.org/wiki/File:Olomouc_24.jpg | zmenšeno na šířku 1920 px, odříznut spodek s lidmi (výška 1080 px) |
| `sumperk.jpg` | Radnice na náměstí Míru v Šumperku | Vlach Pavel | CC BY-SA 4.0 | https://commons.wikimedia.org/wiki/File:%C5%A0umperk_(21).jpg | zmenšeno na šířku 1920 px, odříznut spodek s auty (výška 1320 px) |
| `vyskov.jpg` | Věž radnice a morový sloup na Masarykově náměstí ve Vyškově | Karel Frydrýšek | CC BY-SA 4.0 | https://commons.wikimedia.org/wiki/File:Masarykovo_n%C3%A1m%C4%9Bst%C3%AD,_Vy%C5%A1kov,_okres_Vy%C5%A1kov.jpg | zmenšeno na šířku 1920 px, odříznut spodek (výška 1320 px) |

Nové město: fotku uložit do `public/mesta/` jako `<mesto-bez-diakritiky>.jpg` (šířka kolem 1920 px),
doplnit řádek do tabulky a záznam do `CITY_VISUALS`. Bez fotky se ukáže jméno města
na fialové ploše a mapa.

Fotky Brandýsa, Jeseníku, Olomouce, Šumperka a Vyškova jsou připravené dopředu (24. 12. 2026) — ukážou se,
jakmile bude v adminu vypsaný tábor v tom městě. Licence ověřené přes API Wikimedia Commons 24. 12. 2026.
