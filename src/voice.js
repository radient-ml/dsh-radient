/**
 * Voice Lock pure logic: fail-closed acceptance, WAV duration, provider edge.
 * No DSH package imports; the host supplies the network/credential behavior.
 */
import { VOICE_LANGUAGES, VOICE_PROVIDER_ID, VOICE_PROVIDER_NAME } from './constants.js'
import { isMapsToolName } from './maps-core.js'

export const VOICE_OUTCOMES = ['matched', 'no_target_speech', 'insufficient_audio']

/**
 * Decide whether a 200 transcription body is acceptable under the fail-closed
 * Voice Lock contract. Anything missing or contradictory is rejected.
 * @returns {{accepted:true,text:string}|{accepted:false,reason:string}}
 */
export function evaluateVoiceLockResponse(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { accepted: false, reason: 'missing_metadata' }
  }
  const isolation = payload.speaker_isolation
  if (!isolation || typeof isolation !== 'object' || Array.isArray(isolation)) {
    return { accepted: false, reason: 'missing_metadata' }
  }
  if (isolation.applied !== true) return { accepted: false, reason: 'not_applied' }
  if (isolation.mode !== 'voiceprint') return { accepted: false, reason: 'wrong_mode' }
  if (isolation.degraded !== false) return { accepted: false, reason: 'degraded' }
  if (!VOICE_OUTCOMES.includes(isolation.outcome)) return { accepted: false, reason: 'bad_outcome' }
  if (isolation.outcome === 'matched') {
    if (typeof payload.text !== 'string') return { accepted: false, reason: 'bad_text' }
    return { accepted: true, text: payload.text }
  }
  // no_target_speech / insufficient_audio are normal empty transcripts; never
  // forward any text the server might have included alongside them.
  return { accepted: true, text: '' }
}

/** A plain Error shaped like DSH's SpeechTranscriptionError (we cannot rely on its class identity). */
export function speechError(code, message) {
  const error = new Error(message)
  error.name = 'SpeechTranscriptionError'
  error.code = code
  return error
}

function fourCC(view, offset) {
  return String.fromCharCode(
    view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3),
  )
}

/**
 * Duration of a 16 kHz mono PCM16 WAV from its data chunk. Falls back to the
 * canonical 44-byte header estimate for malformed/unknown input.
 */
export function wavAudioSeconds(bytes) {
  const buffer = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? 0)
  const length = buffer.byteLength
  if (length >= 44) {
    try {
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      if (fourCC(view, 0) === 'RIFF' && fourCC(view, 8) === 'WAVE') {
        let offset = 12
        while (offset + 8 <= length) {
          const id = fourCC(view, offset)
          const size = view.getUint32(offset + 4, true)
          if (id === 'data') {
            const available = Math.min(size, length - (offset + 8))
            return Math.max(0, available / 32000)
          }
          offset += 8 + size + (size % 2)
        }
      }
    } catch {
      /* fall through to the estimate */
    }
  }
  return Math.max(0, (length - 44) / 32000)
}

/**
 * Deterministic speech-output guard metadata check (Phase 1 `tts_safe: false`).
 *
 * Why metadata/exact-name matching rather than regexes on text: free-text
 * heuristics cannot reliably tell whether a sentence quoted Maps content, and
 * `dsh-radient` registers ONLY a speech-to-text (input) provider — DSH 0.3 has no
 * plugin-owned TTS output seam here to intercept. Any TTS caller or wrapper holding
 * a Maps tool result MUST consult this gate (and tool descriptors/results carry
 * `tts_safe: false` + `voice_hint`) before passing text to a speech adapter:
 *  - refuses exact `maps_*` tool names and exact DSH public names
 *    `mcp__radient__maps_*` for those same 7 names (never a broad prefix or
 *    free-text regex; other `mcp__radient__*` tools are unaffected);
 *  - refuses structured results carrying `tts_safe === false` at the top level,
 *    in `structuredContent`, or in DSH's `value.structuredContent` envelope.
 */
const DSH_RADIENT_PREFIX = 'mcp__radient__'

export function isSpeechAllowedForToolResult(toolName, result) {
  if (typeof toolName === 'string') {
    if (isMapsToolName(toolName)) return false
    if (toolName.startsWith(DSH_RADIENT_PREFIX) && isMapsToolName(toolName.slice(DSH_RADIENT_PREFIX.length))) return false
  }
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    if (result.tts_safe === false) return false
    if (result.structuredContent && typeof result.structuredContent === 'object'
      && result.structuredContent.tts_safe === false) return false
    if (result.value && typeof result.value === 'object' && result.value.structuredContent
      && typeof result.value.structuredContent === 'object'
      && result.value.structuredContent.tts_safe === false) return false
  }
  return true
}

export function createVoiceProvider(host) {
  const preparation = {
    snapshot: () => host.getSpeechPreparationState(),
    subscribe: (listener) => host.subscribeSpeechState(listener),
    prepare: () => {},
    cancel: async () => {},
  }
  return {
    info: {
      id: VOICE_PROVIDER_ID,
      name: VOICE_PROVIDER_NAME,
      location: 'cloud',
      languages: [...VOICE_LANGUAGES],
    },
    preparation,
    transcribe: (input, signal) => host.transcribeWithVoiceLock(input, signal),
  }
}

export function mapVoiceProfile(profile) {
  const row = profile && typeof profile === 'object' ? profile : {}
  return {
    id: typeof row.id === 'string' ? row.id : '',
    label: typeof row.label === 'string' ? row.label : '',
    sensitivity: typeof row.sensitivity === 'string' ? row.sensitivity : 'standard',
    isDefault: row.is_default === true,
    modelId: typeof row.model_id === 'string' ? row.model_id : '',
    vectorDim: typeof row.vector_dim === 'number' ? row.vector_dim : 0,
    vectorCount: typeof row.vector_count === 'number' ? row.vector_count : 0,
    consentVersion: typeof row.consent_version === 'string' ? row.consent_version : '',
    consentAcceptedAt: isoOrNull(row.consent_accepted_at),
    createdAt: isoOrNull(row.created_at),
    updatedAt: isoOrNull(row.updated_at),
    lastUsedAt: isoOrNull(row.last_used_at),
    expiresAt: isoOrNull(row.expires_at),
  }
}

function isoOrNull(value) {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('0001-01-01')) return null
  return value
}

export function mapVoiceConsent(consent) {
  const root = consent && typeof consent === 'object' ? consent : {}
  const disclosure = root.disclosure && typeof root.disclosure === 'object' ? root.disclosure : {}
  const out = {
    consentVersion: typeof root.consent_version === 'string' ? root.consent_version : '',
    zeroRetentionMode: root.zero_retention_mode === true,
    inactivityExpiryMonths: typeof root.inactivity_expiry_months === 'number' ? root.inactivity_expiry_months : null,
    maxProfiles: typeof root.max_profiles === 'number' ? root.max_profiles : null,
    maxSamplesPerProfile: typeof root.max_samples_per_profile === 'number' ? root.max_samples_per_profile : null,
    disclosure: {
      summary: typeof disclosure.summary === 'string' ? disclosure.summary : '',
      enrollmentProcessing: typeof disclosure.enrollment_processing === 'string' ? disclosure.enrollment_processing : '',
      storageAndEncryption: typeof disclosure.storage_and_encryption === 'string' ? disclosure.storage_and_encryption : '',
      retentionAndErasure: typeof disclosure.retention_and_erasure === 'string' ? disclosure.retention_and_erasure : '',
      batchScratchHandling: typeof disclosure.batch_scratch_handling === 'string' ? disclosure.batch_scratch_handling : '',
      transcriptionVendorTerms: typeof disclosure.transcription_vendor_terms === 'string' ? disclosure.transcription_vendor_terms : '',
    },
  }
  if (typeof disclosure.live_transcription === 'string') out.disclosure.liveTranscription = disclosure.live_transcription
  return out
}

export function mapVoiceTest(result) {
  const root = result && typeof result === 'object' ? result : {}
  const num = (key, fallback = 0) => typeof root[key] === 'number' ? root[key] : fallback
  return {
    profileId: typeof root.profile_id === 'string' ? root.profile_id : '',
    score: num('score'),
    threshold: num('threshold'),
    effectiveThreshold: num('effective_threshold', num('threshold')),
    matched: root.matched === true,
    presetMatches: root.preset_matches && typeof root.preset_matches === 'object' ? root.preset_matches : {},
    snrDb: num('snr_db'),
    voicedSecs: num('voiced_secs'),
    durationSecs: num('duration_secs'),
  }
}
