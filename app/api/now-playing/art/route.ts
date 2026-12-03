import { NextRequest, NextResponse } from 'next/server';

const ALLOWED_HOST_SUFFIXES = [
  'coverartarchive.org',
  '.archive.org',
  '.deezer.com',
  '.dzcdn.net',
  '.mzstatic.com',
  '.theaudiodb.com',
  '.ytimg.com',
  'img.youtube.com',
  '.googleusercontent.com',
];

function isAllowedArtUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_HOST_SUFFIXES.some((suffix) =>
      suffix.startsWith('.')
        ? host.endsWith(suffix) || host === suffix.slice(1)
        : host === suffix
    );
  } catch {
    return false;
  }
}

export async function GET(req: NextRequest) {
  const url = req.nextUrl.searchParams.get('url');

  if (!url || !isAllowedArtUrl(url)) {
    return NextResponse.json({ error: 'Invalid art URL' }, { status: 400 });
  }

  try {
    const upstream = await fetch(url, { next: { revalidate: 86400 } });
    if (!upstream.ok) {
      return new NextResponse(null, { status: upstream.status });
    }

    const contentType = upstream.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) {
      return NextResponse.json({ error: 'Not an image' }, { status: 415 });
    }

    const buffer = await upstream.arrayBuffer();
    return new NextResponse(buffer, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=86400',
      },
    });
  } catch {
    return new NextResponse(null, { status: 502 });
  }
}
