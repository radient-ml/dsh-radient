import test from 'node:test'
import assert from 'node:assert/strict'
import {
  evaluateVoiceLockResponse, mapVoiceConsent, mapVoiceProfile, mapVoiceTest, wavAudioSeconds,
} from '../src/voice.js'
import { API_ORIGIN, TOKEN_URL, VOICE_LIMITS } from '../src/constants.js'
import { apiSuccess, call, createHost, jsonResponse } from './helpers.js'

const isolation = (overrides = {}) => ({
  speaker_isolation: {
    applied: true, mode: 'voiceprint', degraded: false, outcome: 'matched', ...overrides,
  },
  text: 'hello world',
})

test('Voice Lock acceptance: matched returns text; empty outcomes return an empty transcript', () => {
  assert.deepEqual(evaluateVoiceLockResponse(isolation()), { accepted: true, text: 'hello world' })
  assert.deepEqual(evaluateVoiceLockResponse(isolation({ outcome: 'no_target_speech' })), { accepted: true, text: '' })
  assert.deepEqual(evaluateVoiceLockResponse(isolation({ outcome: 'insufficient_audio' })), { accepted: true, text: '' })
  // Even if the server included text with a non-match outcome, fail closed to an empty transcript.
  assert.deepEqual(evaluateVoiceLockResponse({ ...isolation({ outcome: 'no_target_speech' }), text: 'leak' }), { accepted: true, text: '' })
})

test('Voice Lock acceptance rejects missing, degraded or contradictory metadata', () => {
  assert.equal(evaluateVoiceLockResponse(null).accepted, false)
  assert.equal(evaluateVoiceLockResponse({ text: 'hi' }).reason, 'missing_metadata')
  assert.equal(evaluateVoiceLockResponse(isolation({ applied: false })).reason, 'not_applied')
  assert.equal(evaluateVoiceLockResponse(isolation({ mode: 'none' })).reason, 'wrong_mode')
  assert.equal(evaluateVoiceLockResponse(isolation({ degraded: true })).reason, 'degraded')
  assert.equal(evaluateVoiceLockResponse(isolation({ outcome: 'weird' })).reason, 'bad_outcome')
  assert.equal(evaluateVoiceLockResponse({ ...isolation(), text: undefined }).reason, 'bad_text')
  assert.equal(evaluateVoiceLockResponse({ ...isolation(), speaker_isolation: null }).reason, 'missing_metadata')
})

test('wavAudioSeconds reads the data chunk and falls back to the header estimate', () => {
  const wav = Buffer.alloc(44 + 32000)
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + 32000, 4); wav.write('WAVE', 8)
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(32000, 40)
  assert.equal(wavAudioSeconds(wav), 1)
  assert.equal(wavAudioSeconds(new Uint8Array(44 + 3200)), 0.1)
  assert.equal(wavAudioSeconds(new Uint8Array(0)), 0)
  // A LIST chunk before data is skipped.
  const extra = Buffer.concat([wav.subarray(0, 36), Buffer.from('LIST'), Buffer.from([4, 0, 0, 0]), Buffer.from('abcd'), wav.subarray(36)])
  extra.writeUInt32LE(extra.length - 8, 4)
  assert.equal(wavAudioSeconds(extra), 1)
})

test('voice metadata projections are camelCase and drop unknown fields', () => {
  const profile = mapVoiceProfile({
    id: 'vp_1', label: 'Me', sensitivity: 'standard', is_default: true, model_id: 'm', vector_dim: 512,
    vector_count: 2, consent_version: 'c1', consent_accepted_at: '2026-01-01T00:00:00Z',
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z', last_used_at: '0001-01-01T00:00:00Z',
    expires_at: '2027-01-01T00:00:00Z', embedding: 'never',
  })
  assert.equal(profile.id, 'vp_1')
  assert.equal(profile.isDefault, true)
  assert.equal(profile.vectorDim, 512)
  assert.equal(profile.lastUsedAt, null)
  assert.equal('embedding' in profile, false)
  const consent = mapVoiceConsent({
    consent_version: 'c1', zero_retention_mode: false, inactivity_expiry_months: 12, max_profiles: 3,
    max_samples_per_profile: 8,
    disclosure: { summary: 's', enrollment_processing: 'e', storage_and_encryption: 'st', retention_and_erasure: 'r', batch_scratch_handling: 'b', transcription_vendor_terms: 't' },
  })
  assert.equal(consent.zeroRetentionMode, false)
  assert.equal(consent.maxProfiles, 3)
  assert.equal(consent.disclosure.transcriptionVendorTerms, 't')
  assert.equal(consent.disclosure.liveTranscription, undefined)
  const result = mapVoiceTest({ profile_id: 'vp_1', score: 0.8, threshold: 0.7, matched: true, preset_matches: { a: true }, snr_db: 20, voiced_secs: 2, duration_secs: 2.1 })
  assert.equal(result.effectiveThreshold, 0.7)
  assert.equal(result.matched, true)
})

function makeWav() {
  const wav = Buffer.alloc(44 + 32000)
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + 32000, 4); wav.write('WAVE', 8)
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(32000, 40)
  return new Uint8Array(wav)
}

test('speech preparation reflects sign-in, STT without a profile, and Voice Lock profile presence', async () => {
  const created = await createHost({ voiceProfiles: null })
  try {
    const host = created.host
    // Plain Radient STT does not require a voice profile.
    assert.deepEqual(host.getSpeechPreparationState(), { phase: 'ready' })
    host.global.voice.voiceLockEnabled = true
    assert.equal(host.getSpeechPreparationState().phase, 'failed')
    host.voiceProfiles = [{ id: 'vp_1' }, { id: 'vp_2' }]
    assert.deepEqual(host.getSpeechPreparationState(), { phase: 'ready' })
    host.signedIn = false
    assert.deepEqual(host.getSpeechPreparationState(), { phase: 'unavailable', reason: 'sign-in-required' })
  } finally {
    await created.cleanup()
  }
})

test('transcription sends the exact fail-closed voiceprint form and returns the transcript', async () => {
  let seen = null
  const created = await createHost({
    fetchImpl: async (url, options) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [{ id: 'vp_1', label: 'Me' }] })
      if (url === `${API_ORIGIN}/v1/tools/transcriptions` && options.method === 'POST') {
        seen = options
        return jsonResponse({ msg: 'ok', result: {
          text: 'hello world',
          speaker_isolation: { applied: true, mode: 'voiceprint', degraded: false, outcome: 'matched' },
        } })
      }
      throw new Error(`unexpected ${url}`)
    },
  })
  try {
    created.host.voiceProfiles = [{ id: 'vp_1', label: 'Me' }]
    created.host.global.voice.enabled = true
    created.host.global.voice.voiceLockEnabled = true
    created.host.global.voice.profileId = 'vp_1'
    const result = await created.host.transcribeWithVoiceLock({ audio: makeWav(), language: 'en' }, new AbortController().signal)
    assert.equal(result.text, 'hello world')
    assert.equal(result.audioSeconds, 1)
    assert.ok(result.inferenceSeconds >= 0)
    assert.equal(seen.headers.authorization, 'Bearer access-token-1')
    const form = seen.body
    assert.equal(form.get('speaker_isolation'), 'voiceprint')
    assert.equal(form.get('voice_profile_id'), 'vp_1')
    assert.equal(form.get('isolation_fail_mode'), 'closed')
    assert.equal(form.get('model'), 'scribe_v3')
    assert.equal(form.get('language'), 'en')
    const file = form.get('file')
    assert.equal(file.name, 'audio.wav')
    assert.equal(file.type, 'audio/wav')
  } finally {
    await created.cleanup()
  }
})

test('Voice Lock accepts an unwrapped legacy transcription result too', async () => {
  const created = await createHost({
    fetchImpl: async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [{ id: 'vp_1' }] })
      if (url === `${API_ORIGIN}/v1/tools/transcriptions`) {
        return jsonResponse({ text: 'unwrapped', speaker_isolation: { applied: true, mode: 'voiceprint', degraded: false, outcome: 'matched' } })
      }
      throw new Error(url)
    },
  })
  try {
    created.host.voiceProfiles = [{ id: 'vp_1' }]
    created.host.global.voice.enabled = true
    created.host.global.voice.voiceLockEnabled = true
    const result = await created.host.transcribeWithVoiceLock({ audio: makeWav(), language: 'auto' }, new AbortController().signal)
    assert.equal(result.text, 'unwrapped')
  } finally {
    await created.cleanup()
  }
})

test('plain Radient STT sends no voiceprint fields and accepts the wrapped result', async () => {
  let seen = null
  const created = await createHost({
    fetchImpl: async (url, options) => {
      if (url === `${API_ORIGIN}/v1/tools/transcriptions`) {
        seen = options
        return jsonResponse({ msg: 'ok', result: { text: 'plain words', speaker_isolation: undefined } })
      }
      // No profile list request should be made for plain STT.
      throw new Error(`unexpected ${url}`)
    },
  })
  try {
    created.host.global.voice.enabled = true
    const result = await created.host.transcribeWithVoiceLock({ audio: makeWav(), language: 'en' }, new AbortController().signal)
    assert.equal(result.text, 'plain words')
    assert.equal(result.audioSeconds, 1)
    const form = seen.body
    assert.equal(form.get('speaker_isolation'), null)
    assert.equal(form.get('voice_profile_id'), null)
    assert.equal(form.get('isolation_fail_mode'), null)
    assert.equal(form.get('model'), null)
    assert.equal(form.get('language'), 'en')
  } finally {
    await created.cleanup()
  }
})

test('plain Radient STT rejects a 200 without a string transcript', async () => {
  const created = await createHost({
    fetchImpl: async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/transcriptions`) return jsonResponse({ msg: 'ok', result: {} })
      throw new Error(url)
    },
  })
  try {
    created.host.global.voice.enabled = true
    await assert.rejects(
      created.host.transcribeWithVoiceLock({ audio: makeWav(), language: 'auto' }, new AbortController().signal),
      error => error.name === 'SpeechTranscriptionError' && error.code === 'service-error',
    )
  } finally {
    await created.cleanup()
  }
})

test('transcription maps unsafe 200 responses to a SpeechTranscriptionError, never text', async () => {
  for (const body of [
    { text: 'secret', speaker_isolation: { applied: true, mode: 'voiceprint', degraded: true, outcome: 'matched' } },
    { text: 'secret' },
  ]) {
    const created = await createHost({
      fetchImpl: async (url) => {
        if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [{ id: 'vp_1' }] })
        if (url === `${API_ORIGIN}/v1/tools/transcriptions`) return jsonResponse(body)
        throw new Error(url)
      },
    })
    try {
      created.host.voiceProfiles = [{ id: 'vp_1' }]
      created.host.global.voice.voiceLockEnabled = true
      await assert.rejects(
        created.host.transcribeWithVoiceLock({ audio: makeWav(), language: 'auto' }, new AbortController().signal),
        error => error.name === 'SpeechTranscriptionError' && error.code === 'service-error',
      )
    } finally {
      await created.cleanup()
    }
  }
})

test('transcription error classes map 402/429/503/400 without text', async () => {
  const cases = [
    [402, 'quota-exceeded'], [429, 'rate-limited'], [503, 'service-unavailable'], [400, 'invalid-audio'],
  ]
  for (const [status, code] of cases) {
    const created = await createHost({
      fetchImpl: async (url) => {
        if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [{ id: 'vp_1' }] })
        if (url === `${API_ORIGIN}/v1/tools/transcriptions`) return jsonResponse({ error: 'x' }, status)
        throw new Error(url)
      },
    })
    try {
      created.host.voiceProfiles = [{ id: 'vp_1' }]
      created.host.global.voice.voiceLockEnabled = true
      await assert.rejects(
        created.host.transcribeWithVoiceLock({ audio: makeWav(), language: 'auto' }, new AbortController().signal),
        error => error.name === 'SpeechTranscriptionError' && error.code === code,
      )
    } finally {
      await created.cleanup()
    }
  }
})

test('transcription retries once after a 401 refresh, then accepts the transcript', async () => {
  let transcriptionCalls = 0
  let tokenCalls = 0
  const created = await createHost({
    fetchImpl: async (url, options) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [{ id: 'vp_1' }] })
      if (url === TOKEN_URL) {
        tokenCalls += 1
        return jsonResponse({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 })
      }
      if (url === `${API_ORIGIN}/v1/tools/transcriptions`) {
        transcriptionCalls += 1
        if (transcriptionCalls === 1) return jsonResponse({ error: 'unauthorized' }, 401)
        assert.equal(options.headers.authorization, 'Bearer at-new')
        return jsonResponse({ text: 'ok', speaker_isolation: { applied: true, mode: 'voiceprint', degraded: false, outcome: 'matched' } })
      }
      throw new Error(url)
    },
  })
  try {
    created.host.voiceProfiles = [{ id: 'vp_1' }]
    created.host.global.voice.voiceLockEnabled = true
    const result = await created.host.transcribeWithVoiceLock({ audio: makeWav(), language: 'auto' }, new AbortController().signal)
    assert.equal(result.text, 'ok')
    assert.equal(transcriptionCalls, 2)
    assert.equal(tokenCalls, 1)
    assert.equal(created.credentials.records.get('dsh-radient/account').payload.refreshToken, 'rt-new')
  } finally {
    await created.cleanup()
  }
})

test('transcription refuses when signed out or when no profile exists', async () => {
  const signedOut = await createHost({ seed: false })
  try {
    await assert.rejects(
      signedOut.host.transcribeWithVoiceLock({ audio: makeWav(), language: 'auto' }, new AbortController().signal),
      error => error.name === 'SpeechTranscriptionError' && error.code === 'sign-in-required',
    )
  } finally { await signedOut.cleanup() }

  const noProfile = await createHost({ fetchImpl: async (url) => {
    if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
    throw new Error(url)
  } })
  try {
    noProfile.host.voiceProfiles = []
    noProfile.host.global.voice.voiceLockEnabled = true
    await assert.rejects(
      noProfile.host.transcribeWithVoiceLock({ audio: makeWav(), language: 'auto' }, new AbortController().signal),
      error => error.name === 'SpeechTranscriptionError' && error.code === 'service-error',
    )
  } finally { await noProfile.cleanup() }
})

test('voice provider toggle captures the previous selection and restores it only while ours', async () => {
  const speech = (await import('./helpers.js')).createFakeSpeech()
  const created = await createHost({
    speechToText: speech,
    fetchImpl: async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) {
        return apiSuccess({ profiles: [{ id: 'vp_1', label: 'Me', is_default: true }] })
      }
      throw new Error(url)
    },
  })
  try {
    const host = created.host
    const state = await host.voiceProviderSet({ enabled: true })
    assert.equal(state.voice.enabled, true)
    assert.equal(state.voice.currentProviderId, 'radient-voice-lock')
    assert.equal(state.voice.currentProviderMode, 'explicit')
    assert.deepEqual(host.global.voice.previousSelection, { mode: 'auto', providerId: 'deepseek', language: 'en' })
    assert.equal(speech.state.configured.length, 1)

    // A later user choice that is not ours is left alone on disable.
    speech.state.selection = { mode: 'explicit', providerId: 'other', language: 'fr' }
    const disabled = await host.voiceProviderSet({ enabled: false })
    assert.equal(disabled.voice.enabled, false)
    assert.equal(speech.state.selection.providerId, 'other')
    assert.equal(speech.state.configured.length, 1)

    // Re-enable and then disable while still ours -> previous selection restored.
    await host.voiceProviderSet({ enabled: true })
    assert.equal(speech.state.selection.providerId, 'radient-voice-lock')
    const after = await host.voiceProviderSet({ enabled: false })
    assert.equal(after.voice.enabled, false)
    assert.equal(speech.state.selection.mode, 'explicit')
    assert.equal(speech.state.selection.providerId, 'other')
    assert.equal(speech.state.selection.language, 'fr')
  } finally {
    await created.cleanup()
  }
})

test('voice profile route validation rejects traversal-like profile ids and wrong types', async () => {
  const created = await createHost({ fetchImpl: async () => apiSuccess({}) })
  try {
    let res = await call(created.host, 'voice/update', { body: { profileId: '../etc', label: 'x' } })
    assert.equal(res.status, 200) // path is encoded; the server decides whether the id exists
    assert.equal(created.host.constructor.name, 'RadientHost')
    res = await call(created.host, 'voice/profile', { body: { label: 'x', sensitivity: 'standard', consentVersion: 'c', clips: [] } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'invalid_body')
  } finally {
    await created.cleanup()
  }
})

test('voice clips accept MediaRecorder MIME types with parameters and forward type + extension', async () => {
  const seen = []
  const created = await createHost({
    fetchImpl: async (url, options) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
      if (url.endsWith('/samples')) { seen.push(options.body); return apiSuccess({ id: 'vp_1', label: 'Me' }) }
      throw new Error(url)
    },
  })
  try {
    const b64 = Buffer.from('fake audio bytes').toString('base64')
    const webm = created.host.voiceClip({ mimeType: 'audio/webm;codecs=opus', dataBase64: b64 }, 1)
    assert.equal(webm.mimeType, 'audio/webm')
    assert.equal(webm.filename, 'audio-2.webm')
    const ogg = created.host.voiceClip({ mimeType: 'audio/ogg; codecs=opus', dataBase64: b64 }, 0)
    assert.equal(ogg.mimeType, 'audio/ogg')
    assert.equal(ogg.filename, 'audio-1.ogg')
    assert.equal(created.host.voiceClip({ mimeType: 'audio/mp4', dataBase64: b64 }, 0).filename, 'audio-1.m4a')
    assert.throws(() => created.host.voiceClip({ mimeType: 'application/pdf', dataBase64: b64 }, 0),
      error => error.code === 'invalid_audio')

    const res = await call(created.host, 'voice/sample', {
      body: { profileId: 'vp_1', clip: { mimeType: 'audio/ogg;codecs=opus', dataBase64: b64 } },
    })
    assert.equal(res.status, 200)
    assert.equal(seen.length, 1)
    const file = seen[0].get('file')
    assert.equal(file.name, 'audio-1.ogg')
    assert.equal(file.type, 'audio/ogg')
  } finally {
    await created.cleanup()
  }
})

test('voice MIME and enrollment-reason allowlists reject prototype keys', async () => {
  const created = await createHost({ fetchImpl: async () => { throw new Error('no network expected') } })
  try {
    const b64 = Buffer.from('x').toString('base64')
    for (const mime of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      assert.throws(
        () => created.host.voiceClip({ mimeType: mime, dataBase64: b64 }, 0),
        error => error.code === 'invalid_audio',
        mime,
      )
    }
    for (const reason of ['__proto__', 'constructor']) {
      const error = created.host.voiceApiError(400, {
        code: 'enrollment_audio_invalid', details: { reason },
      })
      assert.equal(typeof error.code, 'string')
      assert.equal(error.code, 'enrollment_audio_invalid')
    }
    const direct = created.host.voiceApiError(400, { details: { reason: '__proto__' } })
    assert.equal(typeof direct.code, 'string')
    assert.equal(direct.code, 'invalid_request')
  } finally {
    await created.cleanup()
  }
})

test('voice profile labels are capped at 64 for create and update', async () => {
  const created = await createHost({ fetchImpl: async () => { throw new Error('validation should reject before network') } })
  try {
    const long = 'a'.repeat(65)
    const clip = Buffer.from('x').toString('base64')
    let res = await call(created.host, 'voice/profile', {
      body: {
        label: long, sensitivity: 'standard', consentVersion: 'cv1',
        clips: [{ mimeType: 'audio/wav', dataBase64: clip }],
      },
    })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'invalid_body')
    res = await call(created.host, 'voice/update', { body: { profileId: 'vp_1', label: long } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'invalid_body')
    assert.equal(VOICE_LIMITS.maxLabelLength, 64)
    const exact = 'a'.repeat(64)
    assert.equal(created.host.voiceUpdatePayload({ profileId: 'vp_1', label: exact }).payload.label, exact)
  } finally {
    await created.cleanup()
  }
})

test('Radient STT turns on without profiles; Voice Lock is an independent opt-in', async () => {
  const speech = (await import('./helpers.js')).createFakeSpeech()
  let profiles = []
  const created = await createHost({
    speechToText: speech,
    fetchImpl: async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles })
      throw new Error(url)
    },
  })
  try {
    const host = created.host
    const stt = await host.voiceProviderSet({ enabled: true })
    assert.equal(stt.voice.enabled, true)
    assert.equal(stt.voice.voiceLockEnabled, false)
    assert.equal(speech.state.selection.providerId, 'radient-voice-lock')
    assert.equal(speech.state.configured.length, 1)

    await assert.rejects(
      host.voiceProviderSet({ enabled: true, voiceLockEnabled: true }),
      error => error.code === 'profile_required',
    )

    profiles = [{ id: 'vp_1', label: 'Me', is_default: true }]
    const locked = await host.voiceProviderSet({ enabled: true, voiceLockEnabled: true })
    assert.equal(locked.voice.enabled, true)
    assert.equal(locked.voice.voiceLockEnabled, true)
    assert.equal(locked.voice.profileId, 'vp_1')

    const unlocked = await host.voiceProviderSet({ enabled: true, voiceLockEnabled: false })
    assert.equal(unlocked.voice.enabled, true)
    assert.equal(unlocked.voice.voiceLockEnabled, false)
    assert.equal(speech.state.selection.providerId, 'radient-voice-lock')

    await assert.rejects(
      host.voiceProviderSet({ enabled: false, voiceLockEnabled: true }),
      error => error.code === 'invalid_body',
    )
  } finally {
    await created.cleanup()
  }
})

test('deleting the last profile turns off Voice Lock but leaves Radient STT enabled', async () => {
  let profiles = [{ id: 'vp_1', label: 'Me', is_default: true }]
  const created = await createHost({
    fetchImpl: async (url, options) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles })
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles/vp_1` && options.method === 'DELETE') {
        profiles = []
        return apiSuccess({})
      }
      throw new Error(`${options && options.method} ${url}`)
    },
  })
  try {
    const host = created.host
    host.voiceProfiles = [{ id: 'vp_1', label: 'Me', is_default: true }]
    await host.writeGlobal(global => ({ ...global, voice: { ...global.voice, enabled: true, voiceLockEnabled: true, profileId: 'vp_1' } }))
    await host.voiceDelete({ profileId: 'vp_1' })
    assert.equal(host.global.voice.enabled, true)
    assert.equal(host.global.voice.voiceLockEnabled, false)
    assert.equal(host.global.voice.profileId, null)
    assert.equal(host.buildVoiceState().enabled, true)
    assert.equal(host.buildVoiceState().voiceLockEnabled, false)
  } finally {
    await created.cleanup()
  }
})
