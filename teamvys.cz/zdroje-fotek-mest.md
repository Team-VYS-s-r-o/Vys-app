# Fotky měst na kartách táborů (`public/mesta/`)

Každá fotka tady musí mít licenci, která dovoluje použití na webu firmy. U licencí
CC BY a CC BY-SA je povinné uvést autora a licenci; karta to dělá sama z údajů
v `src/components/camp-turnus.tsx` (`CITY_VISUALS`).

| Soubor | Co je na fotce | Autor | Licence | Zdroj | Úprava |
|---|---|---|---|---|---|
| `prostejov.jpg` | Věž Nové radnice v Prostějově | Teriii14 | CC BY-SA 4.0 | https://commons.wikimedia.org/wiki/File:Prost%C4%9Bjov_-_radnice.jpg | zmenšeno na šířku 1920 px, na kartě oříznuto |

Nové město: fotku uložit do `public/mesta/` jako `<mesto-bez-diakritiky>.jpg` (šířka kolem 1920 px),
doplnit řádek do tabulky a záznam do `CITY_VISUALS`. Bez fotky karta ukáže jen jméno
města a mapu.
