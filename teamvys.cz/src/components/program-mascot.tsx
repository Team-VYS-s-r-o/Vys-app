'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Kočka (maskot z reelů) uprostřed ciferníku programu: ke každé části krátké video s průhledným
 * pozadím (rozcvička, salto, merch…). Klip se vybírá podle názvu části, takže
 * funguje i u workshopu založeného v adminu.
 *
 * Průhlednost se skládá až v prohlížeči: `public/workshopy/program/<klip>.mp4` je
 * obyčejné H.264 video 840×1680 — nahoře barva (předmnožená alfou), dole maska —
 * a WebGL z něj kreslí průhledný obraz na plátno. Videa s vlastní průhledností
 * (HEVC s alfou pro Safari, VP9 s alfou pro ostatní) se na iPhonu nepřehrála a pak
 * nebylo vidět nic; H.264 přehraje každý prohlížeč.
 * `<klip>.webp` je první snímek: je vidět, než video naběhne, a zůstane, když se
 * video nespustí (režim nízké spotřeby, omezený pohyb, chybějící WebGL).
 *
 * Všechny klipy mají 60 snímků za sekundu. Klip s 24 snímky na telefonu viditelně cuká
 * (do 17. 12. 2026 takové byly všechny kromě „show“), proto sem pomalejší nedávat.
 */

export type MascotClip = 'hello' | 'warm' | 'show' | 'workshop' | 'challenge' | 'stretch' | 'merch';

/** Pořadí je důležité: první shoda vyhrává. Názvy se porovnávají bez diakritiky. */
const RULES: [RegExp, MascotClip][] = [
  [/rozcvi|zahrat|zahriv|warm/, 'warm'],
  [/protah|protaz|strec|stretch|zklidn|uvoln/, 'stretch'],
  [/merch|obchod|stanek|autogram|podpis|foceni/, 'merch'],
  [/challenge|vyzv|soutez|battle|zavod/, 'challenge'],
  [/vystoup|show|exhib|ukazk|predved/, 'show'],
  [/workshop|trik|trenink|nauc|salt|skok/, 'workshop'],
];

export function mascotClipFor(title: string): MascotClip {
  const plain = title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return RULES.find(([pattern]) => pattern.test(plain))?.[1] ?? 'hello';
}

const base = (clip: MascotClip) => `/workshopy/program/${clip}`;

/**
 * Klipy stažené dopředu do paměti. Telefon video sám od sebe napřed nestáhne (`preload` na iPhonu
 * často neplatí) a při střídání částí by na něj kočka čekala.
 */
const clipUrls = new Map<MascotClip, string>();
const clipLoading = new Set<MascotClip>();
function preloadClip(clip: MascotClip) {
  if (clipUrls.has(clip) || clipLoading.has(clip)) return;
  clipLoading.add(clip);
  fetch(`${base(clip)}.mp4`)
    .then((response) => (response.ok ? response.blob() : Promise.reject(new Error(String(response.status)))))
    .then((blob) => clipUrls.set(clip, URL.createObjectURL(blob)))
    // Nestáhl se? Nevadí, video si ho při střídání vezme rovnou z webu.
    .catch(() => undefined)
    .finally(() => clipLoading.delete(clip));
}

/** Jak dlouho smí na plátně zůstat kočka z minulé části, když nový klip ještě nenaskočil. */
const HOLD_MS = 450;

/** Délka klipů v sekundách — podle ní jede proužek pod vybraným řádkem. */
const DWELL_S: Record<MascotClip, number> = { hello: 4.5, warm: 4.3, show: 4.7, workshop: 4.3, challenge: 5, stretch: 5, merch: 4.9 };
export const mascotDwellSeconds = (clip: MascotClip) => DWELL_S[clip];

// Plátno má rozlišení klipů (840 px): kočka se na telefonu kreslí až ~800 px vysoko, 560 bylo rozmazané.
const SIZE = 840;

const VERTEX = `
attribute vec2 p;
varying vec2 v;
void main() {
  v = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

// Horní polovina videa = barva, dolní = maska. Půl bodu od švu se nečte, ať se poloviny neslévají.
const FRAGMENT = `
precision mediump float;
varying vec2 v;
uniform sampler2D t;
void main() {
  vec2 c = vec2(v.x, max(0.5 + v.y * 0.5, 0.5009));
  vec2 m = vec2(v.x, min(v.y * 0.5, 0.4991));
  float a = smoothstep(0.03, 0.97, texture2D(t, m).r);
  gl_FragColor = vec4(min(texture2D(t, c).rgb, vec3(a)), a);
}`;

/** Připraví plátno; vrátí funkci, která na něj nakreslí aktuální snímek videa, nebo null bez WebGL. */
export function createPainter(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false });
  if (!gl) return null;

  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null;
  };
  const vertex = compile(gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  if (!vertex || !fragment || !program) return null;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);

  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'p');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0, 0, 0, 0);

  return {
    paint(video: HTMLVideoElement) {
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      } catch {
        return false;
      }
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return true;
    },
  };
}

export function ProgramMascot({
  clip,
  next,
  index,
  playing,
  loop,
  still,
  onEnded,
}: {
  clip: MascotClip;
  /** Klip další části — načte se dopředu, aby střídání neškubalo. */
  next?: MascotClip;
  /** Pořadí části: i dvě části se stejným klipem se přehrají každá zvlášť. */
  index: number;
  playing: boolean;
  loop: boolean;
  /** Omezený pohyb: jen obrázek, žádné video. */
  still: boolean;
  onEnded: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // Je na plátně už snímek AKTUÁLNÍHO klipu? Dokud ne, je vidět jeho první snímek jako obrázek.
  const [ready, setReady] = useState(false);
  const loaded = useRef(false);
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;

  // Plátno a kreslení: jedno pro celý ciferník, klipy se jen střídají ve videu.
  useEffect(() => {
    if (still) return;
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;
    // Kontext se schválně neuvolňuje: plátno přežívá opakované spuštění efektu a ztracený kontext
    // by na něm už nic nenakreslil. Když o něj prohlížeč přijde sám (telefon v pozadí), obnoví se.
    let painter = createPainter(canvas);

    let frame = 0;
    let lastTime = -1;
    const tick = () => {
      frame = requestAnimationFrame(tick);
      if (!painter || !loaded.current || video.readyState < 2 || video.videoWidth === 0) return;
      if (video.currentTime === lastTime) return;
      if (painter.paint(video)) {
        lastTime = video.currentTime;
        setReady(true);
      }
    };
    frame = requestAnimationFrame(tick);
    const repaint = () => {
      lastTime = -1;
    };
    const lost = (event: Event) => {
      event.preventDefault();
      painter = null;
      setReady(false);
    };
    const restored = () => {
      painter = createPainter(canvas);
      lastTime = -1;
    };
    video.addEventListener('loadeddata', repaint);
    canvas.addEventListener('webglcontextlost', lost);
    canvas.addEventListener('webglcontextrestored', restored);
    return () => {
      cancelAnimationFrame(frame);
      video.removeEventListener('loadeddata', repaint);
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.removeEventListener('webglcontextrestored', restored);
    };
  }, [still]);

  // Nová část: do videa nový klip. Kočka na plátně vydrží stát, dokud nový klip nenaskočí, takže mezi
  // částmi nic neblikne. Když se zdrží, ukáže se místo ní první snímek nové části jako obrázek.
  useEffect(() => {
    if (still) return;
    const video = videoRef.current;
    if (!video) return;
    loaded.current = false;
    const late = window.setTimeout(() => {
      if (!loaded.current) setReady(false);
    }, HOLD_MS);
    // iPhone pustí video bez dotyku jen ztlumené a „inline" — React atribut muted do stránky nezapíše.
    video.muted = true;
    video.defaultMuted = true;
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.src = clipUrls.get(clip) ?? `${base(clip)}.mp4`;
    video.load();
    if (playingRef.current) video.play().catch(() => undefined);
    return () => window.clearTimeout(late);
  }, [clip, index, still]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || still) return;
    video.loop = loop;
    if (playing) video.play().catch(() => undefined);
    else video.pause();
    // `loop` v závislostech: kdo část vybere ručně po dohrání klipu, uvidí ho znovu.
  }, [playing, loop, still]);

  // Příští část (klip i jeho první snímek) se stáhne, až když je ciferník vidět: kdo k němu nedojede, nic nestahuje.
  useEffect(() => {
    if (still || !playing || !next || next === clip) return;
    preloadClip(next);
    new Image().src = `${base(next)}.webp`;
  }, [next, clip, playing, still]);

  // Klip z paměti se nepřehrál: vzít ho rovnou z webu.
  const playFromWeb = () => {
    const video = videoRef.current;
    if (!video || !video.src.startsWith('blob:')) return;
    clipUrls.delete(clip);
    video.src = `${base(clip)}.mp4`;
    video.load();
    if (playingRef.current) video.play().catch(() => undefined);
  };

  const showCanvas = ready && !still;

  return (
    <div aria-hidden className="relative h-full w-full">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={`${base(clip)}.webp`}
        alt=""
        className="absolute inset-0 h-full w-full select-none object-contain"
        style={{ opacity: showCanvas ? 0 : 1 }}
      />
      {still ? null : (
        <>
          <canvas ref={canvasRef} width={SIZE} height={SIZE} className="absolute inset-0 h-full w-full" style={{ opacity: showCanvas ? 1 : 0 }} />
          {/* Video je jen zdroj snímků pro plátno — samo vidět není (obsahuje barvu a masku pod sebou). */}
          <video
            ref={videoRef}
            data-clip={clip}
            muted
            playsInline
            preload="auto"
            onLoadedData={() => {
              loaded.current = true;
            }}
            onError={playFromWeb}
            onEnded={() => onEndedRef.current()}
            className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0"
          />
        </>
      )}
    </div>
  );
}
