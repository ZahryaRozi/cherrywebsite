import { NextResponse } from 'next/server';

const DEFAULT_USERNAME = 'zahryarozi,2619';
const LISTENBRAINZ_API = 'https://api.listenbrainz.org/1/user';
const LISTENBRAINZ_TIMEOUT_MS = 8000;
const PROVIDER_TIMEOUT_MS = 3000;
const CACHE_TTL_MS = 10 * 60 * 1000;

interface ListenBrainzListen {
  track_metadata?: {
    track_name?: string;
    artist_name?: string;
    release_name?: string;
    additional_info?: {
      origin_url?: string;
      spotify_id?: string;
      youtube_id?: string;
      isrc?: string;
      release_mbid?: string;
      recording_mbid?: string;
    };
    mbid_mapping?: {
      recording_mbid?: string;
      recording_name?: string;
      release_mbid?: string;
      caa_id?: number;
      caa_release_mbid?: string;
    };
  };
}

interface MusicBrainzLookup {
  recordingMbid: string | null;
  releaseMbid: string | null;
  isrc: string | null;
}

interface CachedEnrichment {
  art: string | null;
  bpm: number | null;
  cachedAt: number;
}

const enrichmentCache = new Map<string, CachedEnrichment>();

function cleanMetadataText(value: string): string {
  return value
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/\s*[\(\[]\s*(feat\.?|ft\.?|official\s+.*|lyrics?|audio|mv|hd|4k).*?[\)\]]/gi, '')
    .trim();
}

function extractSpotifyTrackId(listen: ListenBrainzListen): string | null {
  const info = listen.track_metadata?.additional_info;
  const candidate = info?.spotify_id || info?.origin_url || '';
  const match = candidate.match(/open\.spotify\.com\/track\/([A-Za-z0-9]+)/);
  if (match) return match[1];
  const uriMatch = candidate.match(/spotify:track:([A-Za-z0-9]+)/);
  return uriMatch ? uriMatch[1] : null;
}

function extractYouTubeVideoId(listen: ListenBrainzListen): string | null {
  const info = listen.track_metadata?.additional_info;
  if (info?.youtube_id && /^[A-Za-z0-9_-]{11}$/.test(info.youtube_id)) {
    return info.youtube_id;
  }
  const url = info?.origin_url || '';
  const match = url.match(
    /(?:(?:music|www)\.)?(?:youtube\.com\/watch\?(?:.*&)?v=|youtu\.be\/)([A-Za-z0-9_-]{11})/
  );
  return match ? match[1] : null;
}

async function fetchJson(
  url: string,
  init?: RequestInit,
  timeoutMs = PROVIDER_TIMEOUT_MS
): Promise<any | null> {
  try {
    const res = await fetch(url, {
      ...init,
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function getYouTubeThumbById(videoId: string): Promise<string> {
  const maxRes = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
  try {
    const res = await fetch(maxRes, {
      method: 'HEAD',
      cache: 'no-store',
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (res.ok) return maxRes;
  } catch {
    // Fall back to hqdefault
  }
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

// --- Provider 1 (Art): YouTube / YouTube Music ---
function findYouTubeThumbnailInTree(node: unknown): { gusercontent?: string; ytimg?: string } {
  const result: { gusercontent?: string; ytimg?: string } = {};
  const stack: unknown[] = [node];

  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;

    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) {
        stack.push(cur[i]);
      }
      continue;
    }

    const obj = cur as Record<string, unknown>;
    if (typeof obj.url === 'string') {
      if (obj.url.startsWith('https://lh3.googleusercontent.com/') && !result.gusercontent) {
        result.gusercontent = obj.url.replace(/=w\d+-h\d+[^&?]*/, '=w500-h500-l90-rj');
      } else if (obj.url.startsWith('https://i.ytimg.com/vi/') && !result.ytimg) {
        result.ytimg = obj.url.split('?')[0];
      }
      if (result.gusercontent) return result;
    }

    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') {
        stack.push(val);
      }
    }
  }

  return result;
}

async function searchYouTubeMusicCover(
  artist: string,
  track: string
): Promise<string | null> {
  const query = `${cleanMetadataText(artist)} ${cleanMetadataText(track)}`.trim();
  if (!query) return null;

  const data = await fetchJson(
    'https://music.youtube.com/youtubei/v1/search?prettyPrint=false',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'X-Origin': 'https://music.youtube.com',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: '1.20240101.01.00',
            hl: 'en',
            gl: 'US',
          },
        },
        query,
      }),
    }
  );

  if (!data) return null;
  const found = findYouTubeThumbnailInTree(data);
  return found.gusercontent || found.ytimg || null;
}

// --- Provider 2 (Art + fallback BPM + ISRC): Deezer ---
async function searchDeezerInfo(
  artist: string,
  track: string
): Promise<{ art: string | null; bpm: number | null; isrc: string | null }> {
  const queries = [
    `artist:"${artist}" track:"${track}"`,
    `${cleanMetadataText(artist)} ${cleanMetadataText(track)}`,
  ];

  for (const rawQuery of queries) {
    if (!rawQuery.trim()) continue;
    const data = await fetchJson(
      `https://api.deezer.com/search?q=${encodeURIComponent(rawQuery)}&limit=1`
    );
    const hit = data?.data?.[0];
    if (!hit) continue;

    const cover =
      hit?.album?.cover_big ||
      hit?.album?.cover_medium ||
      hit?.album?.cover;
    const art = typeof cover === 'string' && cover.startsWith('https://') ? cover : null;

    let bpm: number | null = null;
    let isrc: string | null = null;
    if (hit?.id) {
      const trackData = await fetchJson(`https://api.deezer.com/track/${hit.id}`);
      if (typeof trackData?.bpm === 'number' && trackData.bpm > 0) {
        bpm = trackData.bpm;
      }
      if (typeof trackData?.isrc === 'string' && trackData.isrc.trim()) {
        isrc = trackData.isrc.trim();
      }
    }

    if (art || bpm || isrc) {
      return { art, bpm, isrc };
    }
  }

  return { art: null, bpm: null, isrc: null };
}

// --- Provider 3 (Art): iTunes Search ---
async function searchItunesCover(artist: string, track: string): Promise<string | null> {
  const term = `${cleanMetadataText(artist)} ${cleanMetadataText(track)}`.trim();
  if (!term) return null;

  const data = await fetchJson(
    `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&media=music&entity=song&limit=1`
  );
  const artwork = data?.results?.[0]?.artworkUrl100;
  if (typeof artwork === 'string' && artwork.startsWith('https://')) {
    return artwork.replace('100x100bb', '500x500bb');
  }
  return null;
}

// --- Provider 4 (Art) & ID helper: MusicBrainz + Cover Art Archive ---
async function lookupMusicBrainz(
  artist: string,
  track: string
): Promise<MusicBrainzLookup> {
  const query = `recording:"${cleanMetadataText(track)}" AND artist:"${cleanMetadataText(artist)}"`;
  const data = await fetchJson(
    `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(query)}&fmt=json&limit=1`,
    {
      headers: {
        'User-Agent': 'CherryWebsite/3.7.4 (https://github.com/zahryarozi/CherryWebsite)',
      },
    }
  );
  const rec = data?.recordings?.[0];
  return {
    recordingMbid: typeof rec?.id === 'string' ? rec.id : null,
    releaseMbid: typeof rec?.releases?.[0]?.id === 'string' ? rec.releases[0].id : null,
    isrc: typeof rec?.isrcs?.[0] === 'string' ? rec.isrcs[0] : null,
  };
}

async function checkCoverArtArchiveRelease(releaseMbid?: string | null): Promise<string | null> {
  if (!releaseMbid) return null;
  const frontUrl = `https://coverartarchive.org/release/${encodeURIComponent(releaseMbid)}/front-500`;
  try {
    const res = await fetch(frontUrl, {
      method: 'HEAD',
      cache: 'no-store',
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    return res.ok ? frontUrl : null;
  } catch {
    return null;
  }
}

// --- Provider 5 (Art): TheAudioDB ---
async function searchTheAudioDbCover(
  artist: string,
  track: string,
  album?: string
): Promise<string | null> {
  const cleanArtist = cleanMetadataText(artist);
  const cleanTrack = cleanMetadataText(track);

  if (cleanArtist && cleanTrack) {
    const data = await fetchJson(
      `https://www.theaudiodb.com/api/v1/json/2/searchtrack.php?s=${encodeURIComponent(cleanArtist)}&t=${encodeURIComponent(cleanTrack)}`
    );
    const thumb = data?.track?.[0]?.strTrackThumb;
    if (typeof thumb === 'string' && thumb.startsWith('https://')) {
      return thumb;
    }
  }

  if (cleanArtist && album) {
    const albumData = await fetchJson(
      `https://www.theaudiodb.com/api/v1/json/2/searchalbum.php?s=${encodeURIComponent(cleanArtist)}&a=${encodeURIComponent(cleanMetadataText(album))}`
    );
    const albumThumb = albumData?.album?.[0]?.strAlbumThumb;
    if (typeof albumThumb === 'string' && albumThumb.startsWith('https://')) {
      return albumThumb;
    }
  }

  return null;
}

// --- Provider 1 (BPM): AcousticBrainz ---
async function fetchAcousticBrainzBpm(recordingMbid?: string | null): Promise<number | null> {
  if (!recordingMbid) return null;
  const data = await fetchJson(
    `https://acousticbrainz.org/api/v1/${encodeURIComponent(recordingMbid)}/low-level`
  );
  const bpm = data?.rhythm?.bpm;
  return typeof bpm === 'number' && bpm > 0 ? Math.round(bpm * 10) / 10 : null;
}

// --- Provider 2 (BPM): ReccoBeats ---
async function fetchReccoBeatsBpm(ids: Array<string | null | undefined>): Promise<number | null> {
  const validIds = ids.filter((id): id is string => Boolean(id && id.trim()));
  if (validIds.length === 0) return null;

  for (const id of validIds) {
    const data = await fetchJson(
      `https://api.reccobeats.com/v1/audio-features?ids=${encodeURIComponent(id)}`,
      { headers: { Accept: 'application/json' } }
    );
    const tempo = data?.content?.[0]?.tempo;
    if (typeof tempo === 'number' && tempo > 0) {
      return Math.round(tempo * 10) / 10;
    }
  }

  return null;
}

async function resolveCoverAndBpm(
  listen: ListenBrainzListen,
  recordingMbid?: string
): Promise<{ art: string | null; bpm: number | null }> {
  const meta = listen.track_metadata;
  const mapping = meta?.mbid_mapping;

  const trackName = meta?.track_name || mapping?.recording_name || '';
  const artistName = meta?.artist_name || '';
  const albumName = meta?.release_name || '';

  const cacheKey = `${artistName}::${trackName}::${albumName}`.toLowerCase();
  const cached = enrichmentCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
    return { art: cached.art, bpm: cached.bpm };
  }

  const initialRecordingMbid = recordingMbid || null;
  const initialReleaseMbid =
    mapping?.release_mbid || meta?.additional_info?.release_mbid || null;
  const initialIsrc = meta?.additional_info?.isrc || null;
  const ytVideoId = extractYouTubeVideoId(listen);

  // Query the catalog providers in parallel; YouTube is only used as a last resort.
  const [deezer, mb] = await Promise.all([
    trackName && artistName
      ? searchDeezerInfo(artistName, trackName)
      : Promise.resolve({ art: null, bpm: null, isrc: null }),
    trackName && artistName && (!initialRecordingMbid || !initialIsrc)
      ? lookupMusicBrainz(artistName, trackName)
      : Promise.resolve({ recordingMbid: null, releaseMbid: null, isrc: null }),
  ]);

  const mbLookup: MusicBrainzLookup = {
    recordingMbid: initialRecordingMbid || mb.recordingMbid,
    releaseMbid: initialReleaseMbid || mb.releaseMbid,
    isrc: initialIsrc || deezer.isrc || mb.isrc,
  };

  // --- Album Art Providers: Deezer -> iTunes -> Cover Art Archive -> TheAudioDB -> YouTube ---
  let art: string | null = deezer.art;

  if (!art && trackName && artistName) {
    art = await searchItunesCover(artistName, trackName);
  }

  if (!art) {
    if (mapping?.caa_release_mbid && mapping?.caa_id) {
      art = `https://coverartarchive.org/release/${mapping.caa_release_mbid}/${mapping.caa_id}-500.jpg`;
    } else {
      art = await checkCoverArtArchiveRelease(mbLookup.releaseMbid);
    }
  }

  if (!art && trackName && artistName) {
    art = await searchTheAudioDbCover(artistName, trackName, albumName);
  }

  if (!art) {
    art = ytVideoId
      ? await getYouTubeThumbById(ytVideoId)
      : trackName && artistName
        ? await searchYouTubeMusicCover(artistName, trackName)
        : null;
  }

  // --- BPM Providers (3 total: AcousticBrainz -> ReccoBeats -> Deezer) ---
  let bpm: number | null = await fetchAcousticBrainzBpm(mbLookup.recordingMbid);

  if (!bpm) {
    const spotifyId = extractSpotifyTrackId(listen);
    bpm = await fetchReccoBeatsBpm([spotifyId, mbLookup.isrc]);
  }

  if (!bpm) {
    bpm = deezer.bpm;
  }

  if (enrichmentCache.size > 100) {
    const firstKey = enrichmentCache.keys().next().value;
    if (firstKey !== undefined) enrichmentCache.delete(firstKey);
  }
  enrichmentCache.set(cacheKey, { art, bpm, cachedAt: Date.now() });

  return { art, bpm };
}

export async function GET() {
  const username = (process.env.LISTENBRAINZ_USERNAME || DEFAULT_USERNAME).trim();
  const encodedUser = encodeURIComponent(username);

  try {
    const playingNowRes = await fetch(
      `${LISTENBRAINZ_API}/${encodedUser}/playing-now`,
      { cache: 'no-store', signal: AbortSignal.timeout(LISTENBRAINZ_TIMEOUT_MS) }
    );

    if (!playingNowRes.ok) {
      return NextResponse.json(
        { error: `ListenBrainz playing-now failed (${playingNowRes.status})` },
        { status: playingNowRes.status }
      );
    }

    const playingNowData = await playingNowRes.json();
    const playingNowCount = playingNowData?.payload?.listens?.length ?? 0;
    let listen: ListenBrainzListen | undefined =
      playingNowData?.payload?.playing_now
        ? playingNowData?.payload?.listens?.[0]
        : undefined;
    const isNowPlaying = Boolean(listen);
    let listensCount = 0;

    if (!listen) {
      const listensRes = await fetch(
        `${LISTENBRAINZ_API}/${encodedUser}/listens?count=1`,
        { cache: 'no-store', signal: AbortSignal.timeout(LISTENBRAINZ_TIMEOUT_MS) }
      );

      if (!listensRes.ok) {
        return NextResponse.json(
          { error: `ListenBrainz listens failed (${listensRes.status})` },
          { status: listensRes.status }
        );
      }

      const listensData = await listensRes.json();
      listensCount = listensData?.payload?.listens?.length ?? 0;
      listen = listensData?.payload?.listens?.[0];
    }

    if (!listen?.track_metadata) {
      return NextResponse.json({
        empty: true,
        username,
        playingNowCount,
        listensCount,
      });
    }

    const meta = listen.track_metadata;
    const mapping = meta.mbid_mapping;
    const recordingMbid =
      mapping?.recording_mbid || meta.additional_info?.recording_mbid;
    const { art: rawArt, bpm } = await resolveCoverAndBpm(listen, recordingMbid);
    const art = rawArt ? `/api/now-playing/art?url=${encodeURIComponent(rawArt)}` : null;
    const url =
      meta.additional_info?.origin_url ||
      (recordingMbid
        ? `https://musicbrainz.org/recording/${recordingMbid}`
        : `https://listenbrainz.org/user/${encodedUser}/`);

    return NextResponse.json({
      isNowPlaying,
      name: meta.track_name || mapping?.recording_name || 'Unknown Track',
      artist: meta.artist_name || 'Unknown Artist',
      album: meta.release_name || '',
      url,
      art,
      bpm,
    });
  } catch (err) {
    console.error('Failed to fetch ListenBrainz track:', err);
    return NextResponse.json(
      { error: 'Failed to reach ListenBrainz API' },
      { status: 502 }
    );
  }
}
