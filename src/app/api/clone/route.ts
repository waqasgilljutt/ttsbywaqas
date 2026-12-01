import { NextRequest, NextResponse } from 'next/server';
import { synthesizeSpeech } from '@/lib/edge-tts-service';
import { synthesizeHFVoiceClone } from '@/lib/hf-voice-cloner';
import { MAX_PER_VOICE_CHARACTERS } from '@/lib/user-store';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET() {
  return NextResponse.json(
    {
      status: 'ready',
      engine: 'TTSNexs Free Neural ZeroGPU Cloner',
    },
    { status: 200 }
  );
}

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const text = (formData.get('text') as string) || '';
    const voiceName = (formData.get('voiceName') as string) || 'TTSNexs Cloned Voice';
    const audioFile = formData.get('audio') as Blob | null;
    const refText = ((formData.get('refText') as string) || (formData.get('referenceText') as string) || '').trim();
    const locale = ((formData.get('locale') as string) || 'en-US').trim();
    const tone = ((formData.get('tone') as string) || 'natural').trim();
    const gender = ((formData.get('gender') as string) || 'Male').toLowerCase();
    const userEmail = (formData.get('userEmail') as string) || req.headers.get('x-user-email');
    const apiKey =
      (formData.get('apiKey') as string) ||
      req.headers.get('x-api-key') ||
      req.nextUrl.searchParams.get('key');

    const trimmedText = text.trim();
    if (!trimmedText || trimmedText.length === 0) {
      return NextResponse.json(
        { error: 'Text to synthesize in cloned voice cannot be empty.' },
        { status: 400 }
      );
    }

    const charCount = trimmedText.length;

    // 1. External Scraper & Developer API Key Protection (API stays strictly paid)
    if (apiKey) {
      const { validateApiKey } = await import('@/lib/api-key-store');
      const keyCheck = validateApiKey(apiKey, charCount);
      if (!keyCheck.valid) {
        return NextResponse.json(
          {
            success: false,
            error: keyCheck.error || 'Invalid or expired Developer API Key.',
            orderCustomKey: 'https://ttsnexs.online/api-access',
            contact: 'muhammadwaqasmwg@gmail.com',
          },
          { status: 401 }
        );
      }
    } else {
      const { isInternalWebRequest } = await import('@/lib/api-key-store');
      const isInternal = isInternalWebRequest(req);
      if (!isInternal && !userEmail) {
        return NextResponse.json(
          {
            success: false,
            error: 'Unauthorized: External API access requires an authorized Developer API Key.',
            message:
              'To order a custom API Key with your desired quota (1 Million, 5M, 10M, 50M+ characters), visit https://ttsnexs.online/api-access or contact TTSNexs on WhatsApp.',
            apiPortalUrl: 'https://ttsnexs.online/api-access',
          },
          { status: 401 }
        );
      }

      if (!userEmail) {
        return NextResponse.json(
          { error: 'Please sign in with your verified Gmail account to use free AI voice cloning.' },
          { status: 401 }
        );
      }
    }

    // 2. Enforce Per-Voice Limit of 50,000 Characters
    if (charCount > MAX_PER_VOICE_CHARACTERS) {
      return NextResponse.json(
        {
          error: `Text exceeds the maximum per-voice limit of ${MAX_PER_VOICE_CHARACTERS.toLocaleString()} characters (current: ${charCount.toLocaleString()} characters).`,
        },
        { status: 400 }
      );
    }

    const hasAudio = Boolean(audioFile && audioFile.size > 0);
    const hasPresetVoice = Boolean(formData.get('gender') || formData.get('voiceName'));

    if (!hasAudio && !hasPresetVoice) {
      return NextResponse.json(
        { error: 'A voice sample audio recording or voice profile is required for cloning.' },
        { status: 400 }
      );
    }

    let buffer: Buffer = Buffer.alloc(0);
    let contentType = 'audio/wav';
    let engineUsed = 'HF-ZeroGPU';

    if (hasAudio && audioFile) {
      const arrayBuffer = await audioFile.arrayBuffer();
      const rawAudioBuffer = Buffer.from(arrayBuffer);

      console.log(
        `[HF Clone] Synthesizing ${charCount} chars (locale=${locale}, tone=${tone}) via Free Hugging Face ZeroGPU pool...`
      );
      const result = await synthesizeHFVoiceClone(rawAudioBuffer, trimmedText, {
        refText,
        locale,
        tone,
        removeSilence: true,
        timeoutMs: 48000,
      });
      buffer = result.buffer;
      contentType = result.contentType;
      engineUsed = result.engine;
    } else {
      // Fallback preset voice synthesis via free Edge TTS
      engineUsed = 'EdgeTTS-Preset';
      const isMale = gender === 'male';
      const selectedBaseVoice = isMale
        ? 'en-US-BrianMultilingualNeural'
        : 'en-US-AvaMultilingualNeural';

      const edgeResult = await synthesizeSpeech(trimmedText, {
        voice: selectedBaseVoice,
        rate: '+0%',
        pitch: '+0Hz',
        volume: '+0%',
      });
      buffer = edgeResult.buffer;
      contentType = edgeResult.contentType;
    }

    // Deduct quota only for Developer API Key requests (Web Voice Cloning is 100% Free)
    if (apiKey) {
      const { deductApiKeyChars } = await import('@/lib/api-key-store');
      deductApiKeyChars(apiKey, charCount);
    }

    const fileExt = contentType.includes('wav') ? 'wav' : 'mp3';

    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Length': buffer.length.toString(),
        'Content-Disposition': `inline; filename="cloned-${encodeURIComponent(voiceName)}.${fileExt}"`,
        'X-Cloning-Engine': engineUsed,
        'Cache-Control': 'no-cache',
      },
    });
  } catch (err: unknown) {
    console.error('Error in /api/clone:', err);
    return NextResponse.json(
      {
        error: (err as Error)?.message || 'Voice cloning failed. Please wait a moment and try again.',
      },
      { status: 500 }
    );
  }
}
