'use client';

import { useEffect, useState, useRef } from 'react';
import MusicAura from './MusicAura';

type Track = {
  isNowPlaying: boolean;
  name: string;
  artist: string;
  album: string;
  url: string;
  art: string | null;
  bpm: number | null;
};

export default function NowPlaying() {
  const [track, setTrack] = useState<Track | null>(null);
  const [auraColor, setAuraColor] = useState<string>('#FF94B4'); // Fallback in case the Image doesnt load
  const [artFailed, setArtFailed] = useState(false);
  const bannerRef = useRef<HTMLAnchorElement>(null);
  const isFetchingRef = useRef(false);

  // Ensure extracted aura colors stay bright enough to read on a dark scrim
  const ensureReadableColor = (r: number, g: number, b: number) => {
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    if (Math.max(r, g, b) < 35) {
      return '#FF94B4';
    }
    if (luma < 155) {
      const t = (155 - luma) / (255 - luma);
      r = Math.round(r + (255 - r) * t);
      g = Math.round(g + (255 - g) * t);
      b = Math.round(b + (255 - b) * t);
    }
    const toHex = (n: number) => n.toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  };

  // Function to extract dominant color from the image/cover
  const getAverageColor = (url: string) => {
    const img = new Image();
    img.crossOrigin = "Anonymous"; // Idk what this does, apparently is mandatory when moving variables from one side to the other
    img.src = url;
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        canvas.width = 1;
        canvas.height = 1;
        ctx.drawImage(img, 0, 0, 1, 1);
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
        setAuraColor(ensureReadableColor(r, g, b));
      } catch {
        setAuraColor('#FF94B4');
      }
    };
  };

  async function fetchTrack() {
    if (isFetchingRef.current) return;
    isFetchingRef.current = true;
    try {
      const res = await fetch('/api/now-playing');
      if (!res.ok) {
        console.warn(`NowPlaying API returned ${res.status}`);
        return;
      }
      const data = await res.json();
      if (!data || data.empty) {
        setTrack(null);
        return;
      }
      setTrack(data);
      setArtFailed(false);
      if (data?.art) {
        getAverageColor(data.art);
      }
    } catch (err) {
      console.error("Failed to fetch track:", err);
    } finally {
      isFetchingRef.current = false;
    }
  }

  useEffect(() => {
    fetchTrack();
    const interval = setInterval(fetchTrack, 10000);
    return () => clearInterval(interval);
  }, []);

  if (!track) return null;

  const bpm = track.bpm && track.bpm > 0 ? track.bpm : 20;
  const beatDurationSec = (60 / bpm).toFixed(3);
  const beatStyle = { '--beat-duration': `${beatDurationSec}s` } as React.CSSProperties;

  return (
    <>
      {/* Pass the extracted color to the Aura */}
      <MusicAura 
        isActive={track.isNowPlaying} 
        containerRef={bannerRef} 
        color={auraColor} 
      />

      <div className="relative">
        {track.isNowPlaying && (
          <div
            aria-hidden="true"
            className="absolute -inset-3 rounded-[1.75rem] md:rounded-[2.25rem] pointer-events-none blur-2xl animate-card-beat-glow"
            style={{
              ...beatStyle,
              backgroundColor: auraColor,
            }}
          />
        )}

        <a
          ref={bannerRef}
          href={track.url}
          target="_blank"
          rel="noopener noreferrer"
          className="group relative z-10 flex items-center gap-4 md:gap-6 overflow-hidden border border-white/10 rounded-[1.5rem] md:rounded-[2rem] p-4 md:p-5 transition-all hover:border-primary/70 bg-[#1C1B1F]/70 backdrop-blur-md"
          style={{
            borderColor: track.isNowPlaying ? `${auraColor}66` : undefined,
            boxShadow: track.isNowPlaying ? `0 0 40px ${auraColor}38` : undefined,
          }} 
        >
        {/* Background Art Logic */}
        {track.art && !artFailed && (
          <>
            <div className={`absolute inset-0 overflow-hidden transition-opacity duration-1000 ${track.isNowPlaying ? 'animate-nowplaying-pulse' : 'opacity-50'}`}>
              <div className="absolute inset-0 scale-125 blur-xl bg-cover bg-center" style={{ backgroundImage: `url("${track.art}")` }} />
            </div>
            <div className="absolute inset-0 bg-[#1C1B1F]/45" />
            <div className="absolute inset-0 bg-gradient-to-r from-[#1C1B1F]/65 via-[#1C1B1F]/40 to-[#1C1B1F]/55" />
          </>
        )}

        <div className="relative z-10 flex items-center gap-4 md:gap-6 w-full drop-shadow-sm">
          {track.art && !artFailed ? (
            <img
              src={track.art}
              alt={track.album}
              onError={() => setArtFailed(true)}
              className="w-14 h-14 md:w-16 md:h-16 rounded-xl object-cover shrink-0 shadow-lg"
            />
          ) : (
            <div className="w-14 h-14 md:w-16 md:h-16 rounded-xl bg-white/5 shrink-0 flex items-center justify-center text-zinc-400 text-xl">♪</div>
          )}

          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-1">
              {track.isNowPlaying ? (
                <>
                  <span className="relative flex h-2 w-2 shrink-0">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full opacity-75" style={{ backgroundColor: auraColor }} />
                    <span className="relative inline-flex rounded-full h-2 w-2" style={{ backgroundColor: auraColor }} />
                  </span>
                  <span className="text-[10px] tracking-widest font-bold font-headline" style={{ color: auraColor }}>
                    I'M CURRENTLY (Literally rn, this is Live) LISTENING TO:
                  </span>
                </>
              ) : (
                <span className="text-zinc-300 text-[10px] tracking-widest font-bold font-headline">I last lisetened to the next beautiful song: </span>
              )}
            </div>
            <p className="text-white font-headline font-bold text-sm md:text-base truncate">{track.name}</p>
            <p className="text-zinc-200 text-xs md:text-sm truncate">{track.artist}</p>
          </div>
          <span className="text-zinc-300 group-hover:text-primary transition-colors shrink-0 pr-1">→</span>
        </div>
      </a>
      </div>
    </>
  );
}