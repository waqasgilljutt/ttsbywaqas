import crypto from 'crypto';
import { Client } from '@gradio/client';
import { splitScriptIntoNaturalChunks } from './batch-synthesizer';

/**
 * 5-Cluster Free Hugging Face ZeroGPU Voice Cloning Pool ($0 Cost)
 *
 * Supported Free Open-Source Clusters:
 * 1. ResembleAI/Chatterbox (English Ultra-Natural Zero-Shot Cloning)
 * 2. ResembleAI/Chatterbox-Multilingual (23 Languages: English, Hindi, Arabic, French, German, Spanish, Turkish, etc.)
 * 3. hasanbasbunar/Voice-Cloning-XTTS-v2 (17 Languages Coqui XTTS-v2)
 * 4. tonyassi/voice-clone (Fast Coqui XTTS-v2)
 * 5. mrfakename/E2-F5-TTS (Flow-Matching Zero-Shot Cloning)
 */

let requestCounter = 0;
const clientCache = new Map<string, Client>();
const exhaustedTokens = new Map<string, number>();

interface CachedHasanUpload {
  hash: string;
  url: string;
  timestamp: number;
}
let cachedHasanUpload: CachedHasanUpload | null = null;

export interface HFVoiceCloneOptions {
  refText?: string;
  locale?: string;
  tone?: 'natural' | 'deep' | 'warm' | 'energetic' | string;
  removeSilence?: boolean;
  timeoutMs?: number;
}

export interface HFVoiceCloneResult {
  buffer: Buffer;
  contentType: string;
  engine: string;
}

function markTokenExhausted(token?: `hf_${string}`) {
  if (token) {
    exhaustedTokens.set(token, Date.now());
  }
}

function getTokens(): (`hf_${string}` | undefined)[] {
  const raw =
    process.env.HF_TOKENS ||
    process.env.HF_TOKEN ||
    process.env.HUGGINGFACE_TOKEN ||
    '';

  const tokens = raw
    .split(',')
    .map((t) => t.trim())
    .filter((t): t is `hf_${string}` => t.startsWith('hf_'));

  const now = Date.now();
  const activeTokens = tokens.filter((t) => {
    const exhaustedAt = exhaustedTokens.get(t);
    return !exhaustedAt || now - exhaustedAt > 20 * 60 * 1000;
  });
  const cooledTokens = tokens.filter((t) => !activeTokens.includes(t));

  if (activeTokens.length > 0 || cooledTokens.length > 0) {
    return [...activeTokens, ...cooledTokens, undefined];
  }
  return [undefined];
}

async function getClientForSpace(spaceName: string, token?: `hf_${string}`): Promise<Client> {
  const cacheKey = `${spaceName}_${token || 'anonymous'}`;
  const cached = clientCache.get(cacheKey);
  if (cached) return cached;

  try {
    const client = await Client.connect(spaceName, token ? { token } : undefined);
    clientCache.set(cacheKey, client);
    return client;
  } catch (err) {
    clientCache.delete(cacheKey);
    throw err;
  }
}

function isQuotaExceededError(err: unknown): boolean {
  const msg = String((err as Error)?.message || err).toLowerCase();
  return (
    msg.includes('zerogpu') ||
    msg.includes('quota') ||
    msg.includes('runs limit') ||
    msg.includes('cooldown') ||
    msg.includes('rate limit') ||
    msg.includes('429')
  );
}

function detectAudioMeta(buffer: Buffer): { ext: string; mime: string; isWav: boolean } {
  if (buffer.length >= 12) {
    if (
      buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
      buffer[8] === 0x57 && buffer[9] === 0x41 && buffer[10] === 0x56 && buffer[11] === 0x45
    ) {
      return { ext: 'wav', mime: 'audio/wav', isWav: true };
    }
    if (
      (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) ||
      (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33)
    ) {
      return { ext: 'mp3', mime: 'audio/mpeg', isWav: false };
    }
    if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
      return { ext: 'webm', mime: 'audio/webm', isWav: false };
    }
    if (buffer[0] === 0x4f && buffer[1] === 0x67 && buffer[2] === 0x67 && buffer[3] === 0x53) {
      return { ext: 'ogg', mime: 'audio/ogg', isWav: false };
    }
  }
  return { ext: 'wav', mime: 'audio/wav', isWav: false };
}

function toAudioFile(buffer: Buffer): File {
  const { ext, mime } = detectAudioMeta(buffer);
  return new File([buffer as unknown as BlobPart], `voice_sample.${ext}`, { type: mime });
}

function detectChatterboxLang(text: string, locale?: string): string {
  // Script detection overrides locale when user pastes non-Latin script
  if (/[\u0900-\u097F]/.test(text)) return 'hi'; // Devanagari (Hindi)
  if (/[\u0600-\u06FF]/.test(text)) return 'ar'; // Arabic / Urdu script
  if (/[\u4E00-\u9FFF]/.test(text)) return 'zh';
  if (/[\u3040-\u30FF]/.test(text)) return 'ja';
  if (/[\uAC00-\uD7AF]/.test(text)) return 'ko';
  if (/[\u0400-\u04FF]/.test(text)) return 'ru';

  const base = (locale || 'en-US').split('-')[0].toLowerCase();
  const supported = new Set([
    'ar', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'he', 'hi', 'it',
    'ja', 'ko', 'ms', 'nl', 'no', 'pl', 'pt', 'ru', 'sv', 'sw', 'tr', 'zh',
  ]);
  if (base === 'ur') return 'hi';
  return supported.has(base) ? base : 'en';
}

function detectXttsLang(text: string, locale?: string): string {
  const code = detectChatterboxLang(text, locale);
  const map: Record<string, string> = {
    en: 'English',
    fr: 'French',
    es: 'Spanish',
    de: 'German',
    it: 'Italian',
    pt: 'Portuguese',
    pl: 'Polish',
    tr: 'Turkish',
    ru: 'Russian',
    nl: 'Dutch',
    ar: 'Arabic',
    zh: 'Chinese',
    ja: 'Japanese',
    ko: 'Korean',
    hi: 'Hindi',
  };
  return map[code] || 'English';
}

function getToneParams(tone?: string): { exaggeration: number; temperature: number } {
  switch ((tone || 'natural').toLowerCase()) {
    case 'energetic':
      return { exaggeration: 0.72, temperature: 0.85 };
    case 'deep':
      return { exaggeration: 0.35, temperature: 0.7 };
    case 'warm':
      return { exaggeration: 0.55, temperature: 0.75 };
    default:
      return { exaggeration: 0.5, temperature: 0.8 };
  }
}

async function runWithTimeoutAndTokenFailover(
  spaceName: string,
  timeoutMs: number,
  invoker: (client: Client) => Promise<unknown>
): Promise<{ buffer: Buffer; contentType: string }> {
  const tokens = getTokens();
  let lastErr: unknown = null;

  for (const token of tokens) {
    let timeoutId: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(
        () => reject(new Error(`${spaceName} request timed out after ${Math.round(timeoutMs / 1000)}s`)),
        timeoutMs
      );
    });

    try {
      const client = await getClientForSpace(spaceName, token);
      const result: any = await Promise.race([invoker(client), timeoutPromise]);
      if (timeoutId) clearTimeout(timeoutId);

      const outputData = result?.data?.[0];
      const audioUrl = typeof outputData === 'string' ? outputData : outputData?.url;
      if (!audioUrl) {
        throw new Error(`No audio URL returned from ${spaceName}`);
      }

      const res = await fetch(audioUrl, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} downloading audio from ${spaceName}`);
      }

      const arrayBuffer = await res.arrayBuffer();
      return {
        buffer: Buffer.from(arrayBuffer),
        contentType: res.headers.get('content-type') || 'audio/wav',
      };
    } catch (err) {
      if (timeoutId) clearTimeout(timeoutId);
      clientCache.delete(`${spaceName}_${token || 'anonymous'}`);
      lastErr = err;

      if (isQuotaExceededError(err) && token !== undefined) {
        console.warn(`[HF Pool] Token quota hit on ${spaceName}, switching to backup/anonymous pool...`);
        markTokenExhausted(token);
        continue;
      }
      throw err;
    }
  }

  throw lastErr;
}

async function tryChatterboxEnglish(
  audioBuffer: Buffer,
  targetText: string,
  tone: string | undefined,
  timeoutMs: number
): Promise<HFVoiceCloneResult> {
  const { exaggeration, temperature } = getToneParams(tone);
  const { buffer, contentType } = await runWithTimeoutAndTokenFailover(
    'ResembleAI/Chatterbox',
    timeoutMs,
    async (client) => {
      const audioFile = toAudioFile(audioBuffer);
      return client.predict('/generate_tts_audio', [
        targetText,
        audioFile,
        exaggeration,
        temperature,
        0, // seed
        0.5, // cfgw
        false, // vad_trim_input
      ]);
    }
  );
  return { buffer, contentType, engine: 'Chatterbox-ZeroGPU' };
}

async function tryChatterboxMultilingual(
  audioBuffer: Buffer,
  targetText: string,
  locale: string | undefined,
  tone: string | undefined,
  timeoutMs: number
): Promise<HFVoiceCloneResult> {
  const langId = detectChatterboxLang(targetText, locale);
  const { exaggeration, temperature } = getToneParams(tone);
  const { buffer, contentType } = await runWithTimeoutAndTokenFailover(
    'ResembleAI/Chatterbox-Multilingual',
    timeoutMs,
    async (client) => {
      const audioFile = toAudioFile(audioBuffer);
      return client.predict('/generate_tts_audio', [
        targetText,
        langId,
        audioFile,
        exaggeration,
        temperature,
        0, // seed
        0.5, // cfgw
      ]);
    }
  );
  return { buffer, contentType, engine: `Chatterbox-Multilingual-${langId}` };
}

async function tryHasanXTTS(
  audioBuffer: Buffer,
  targetText: string,
  locale: string | undefined,
  removeSilence: boolean,
  timeoutMs: number
): Promise<HFVoiceCloneResult> {
  const { isWav } = detectAudioMeta(audioBuffer);
  if (!isWav) {
    throw new Error('Hasan XTTS-v2 requires RIFF WAV audio');
  }

  const language = detectXttsLang(targetText, locale);
  const audioHash = crypto.createHash('sha256').update(audioBuffer).digest('hex');

  const { buffer, contentType } = await runWithTimeoutAndTokenFailover(
    'hasanbasbunar/Voice-Cloning-XTTS-v2',
    timeoutMs,
    async (client) => {
      let fileUrl = '';
      if (
        cachedHasanUpload &&
        cachedHasanUpload.hash === audioHash &&
        Date.now() - cachedHasanUpload.timestamp < 3600000
      ) {
        fileUrl = cachedHasanUpload.url;
      } else {
        const audioFile = new File([audioBuffer as unknown as BlobPart], 'voice_sample.wav', {
          type: 'audio/wav',
        });
        const uploadRes = await client.upload_files(
          'https://hasanbasbunar-voice-cloning-xtts-v2.hf.space',
          [audioFile]
        );
        const uploadedFile = uploadRes?.files?.[0];
        if (!uploadedFile) {
          throw new Error('Failed to upload reference audio to Hasan XTTS');
        }
        fileUrl = 'https://hasanbasbunar-voice-cloning-xtts-v2.hf.space/gradio_api/file=' + uploadedFile;
        cachedHasanUpload = { hash: audioHash, url: fileUrl, timestamp: Date.now() };
      }

      return client.predict('/voice_clone_synthesis', [
        targetText,
        fileUrl,
        null, // example_audio_name
        language,
        0.75, // temperature
        1, // speed
        true, // do_sample
        5, // repetition_penalty
        1, // length_penalty
        30, // gpt_cond_len
        50, // top_k
        0.85, // top_p
        removeSilence,
        -45, // silence_threshold
        300, // min_silence_len
        100, // keep_silence
        'Native XTTS splitting',
        250, // max_chars_per_segment
        false, // enable_preprocessing
      ]);
    }
  );
  return { buffer, contentType, engine: `XTTS-v2-${language}` };
}

async function tryTonyAssiXTTS(
  audioBuffer: Buffer,
  targetText: string,
  timeoutMs: number
): Promise<HFVoiceCloneResult> {
  const { buffer, contentType } = await runWithTimeoutAndTokenFailover(
    'tonyassi/voice-clone',
    timeoutMs,
    async (client) => {
      const audioFile = toAudioFile(audioBuffer);
      return client.predict('/clone', [targetText, audioFile]);
    }
  );
  return { buffer, contentType, engine: 'XTTS-v2-Fast' };
}

async function tryF5TTS(
  audioBuffer: Buffer,
  targetText: string,
  refText: string,
  removeSilence: boolean,
  timeoutMs: number
): Promise<HFVoiceCloneResult> {
  const { buffer, contentType } = await runWithTimeoutAndTokenFailover(
    'mrfakename/E2-F5-TTS',
    timeoutMs,
    async (client) => {
      const audioFile = toAudioFile(audioBuffer);
      return client.predict('/predict', [audioFile, refText, targetText, removeSilence]);
    }
  );
  return { buffer, contentType, engine: 'F5-TTS-FlowMatching' };
}

function concatWavBuffers(buffers: Buffer[]): { buffer: Buffer; contentType: string } {
  if (buffers.length === 1) {
    return { buffer: buffers[0], contentType: 'audio/wav' };
  }

  const pcmParts: Buffer[] = [];
  let totalPcm = 0;
  let headerRef: Buffer | null = null;

  for (const buf of buffers) {
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') {
      continue;
    }
    if (!headerRef) {
      headerRef = Buffer.from(buf.subarray(0, 44));
    }
    let offset = 12;
    while (offset < buf.length - 8) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      if (id === 'data') {
        const pcm = buf.subarray(offset + 8, Math.min(buf.length, offset + 8 + size));
        pcmParts.push(pcm);
        totalPcm += pcm.length;
        break;
      }
      offset += 8 + size;
    }
  }

  if (!headerRef || pcmParts.length === 0) {
    return { buffer: Buffer.concat(buffers), contentType: 'audio/mpeg' };
  }

  headerRef.writeUInt32LE(36 + totalPcm, 4);
  headerRef.writeUInt32LE(totalPcm, 40);
  return { buffer: Buffer.concat([headerRef, ...pcmParts]), contentType: 'audio/wav' };
}

async function synthesizeSingleChunk(
  audioBuffer: Buffer,
  chunkText: string,
  options: HFVoiceCloneOptions
): Promise<HFVoiceCloneResult> {
  const { refText = '', locale, tone, removeSilence = true, timeoutMs = 45000 } = options;
  const langCode = detectChatterboxLang(chunkText, locale);
  const isEnglish = langCode === 'en';

  const englishEngines = [
    { name: 'Chatterbox-English', fn: () => tryChatterboxEnglish(audioBuffer, chunkText, tone, timeoutMs) },
    { name: 'XTTS-v2-Fast', fn: () => tryTonyAssiXTTS(audioBuffer, chunkText, timeoutMs) },
    { name: 'XTTS-v2-Hasan', fn: () => tryHasanXTTS(audioBuffer, chunkText, locale, removeSilence, timeoutMs) },
    { name: 'Chatterbox-Multilingual', fn: () => tryChatterboxMultilingual(audioBuffer, chunkText, locale, tone, timeoutMs) },
    { name: 'F5-TTS', fn: () => tryF5TTS(audioBuffer, chunkText, refText, removeSilence, timeoutMs) },
  ];

  const multilingualEngines = [
    { name: 'Chatterbox-Multilingual', fn: () => tryChatterboxMultilingual(audioBuffer, chunkText, locale, tone, timeoutMs) },
    { name: 'XTTS-v2-Hasan', fn: () => tryHasanXTTS(audioBuffer, chunkText, locale, removeSilence, timeoutMs) },
    { name: 'XTTS-v2-Fast', fn: () => tryTonyAssiXTTS(audioBuffer, chunkText, timeoutMs) },
    { name: 'F5-TTS', fn: () => tryF5TTS(audioBuffer, chunkText, refText, removeSilence, timeoutMs) },
  ];

  const pool = isEnglish ? englishEngines : multilingualEngines;
  const startIdx = requestCounter++ % Math.min(2, pool.length);
  const ordered = [...pool.slice(startIdx), ...pool.slice(0, startIdx), ...pool.slice(Math.min(2, pool.length))];
  // Deduplicate in case slice overlapped
  const seen = new Set<string>();
  const uniqueEngines = ordered.filter((e) => {
    if (seen.has(e.name)) return false;
    seen.add(e.name);
    return true;
  });

  const errors: string[] = [];
  for (const engine of uniqueEngines) {
    try {
      console.log(`[HF ZeroGPU Pool] Trying ${engine.name} (lang=${langCode})...`);
      const res = await engine.fn();
      console.log(`[HF ZeroGPU Pool] ${engine.name} succeeded (${res.buffer.length} bytes).`);
      return res;
    } catch (err) {
      const msg = (err as Error)?.message || String(err);
      console.warn(`[HF ZeroGPU Pool] ${engine.name} failed: ${msg}`);
      errors.push(`${engine.name}: ${msg}`);
    }
  }

  throw new Error(
    `All free Hugging Face GPU clusters are currently busy or cooling down. Please wait 15 seconds and try again. (${errors.slice(0, 2).join(' | ')})`
  );
}

/**
 * Main Free Hugging Face Voice Cloning Entry Point
 */
export async function synthesizeHFVoiceClone(
  audioInput: Blob | Buffer,
  targetText: string,
  options: HFVoiceCloneOptions = {}
): Promise<HFVoiceCloneResult> {
  const audioBuffer = Buffer.isBuffer(audioInput)
    ? audioInput
    : Buffer.from(await audioInput.arrayBuffer());

  // Chatterbox has a 300-char max per call, so split cleanly at 260 chars if needed
  const chunks = splitScriptIntoNaturalChunks(targetText.trim(), 260);
  if (chunks.length <= 1) {
    return synthesizeSingleChunk(audioBuffer, chunks[0] || targetText.trim(), options);
  }

  const audioBuffers: Buffer[] = [];
  let lastEngine = 'HF-ZeroGPU';
  for (const chunk of chunks) {
    const res = await synthesizeSingleChunk(audioBuffer, chunk, options);
    audioBuffers.push(res.buffer);
    lastEngine = res.engine;
  }

  const merged = concatWavBuffers(audioBuffers);
  return {
    buffer: merged.buffer,
    contentType: merged.contentType,
    engine: lastEngine,
  };
}
