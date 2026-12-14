// Live transcription: stream the microphone to the backend (/ws/listen) and
// get text back while the child is still talking (partial), then once they
// stop (final). The Pose Studio uses it to react to "hey CORAL" as it's said.
//
// The mic is captured at the browser's own rate and resampled here to 16 kHz:
// Firefox can't connect a mic to an AudioContext running at another rate.

import { LISTEN_WS } from '../config'

export type LiveEvent =
  | { type: 'speech_start' }
  | { type: 'partial' | 'final'; text: string; wake: boolean }

const TARGET_RATE = 16000
/** Audio per message to the server (s). */
const SEND_EVERY_S = 0.1
/** How often the mic level is reported (s). */
const LEVEL_EVERY_S = 0.05

/** Hands the mic's samples (128 per call) to the page. */
const WORKLET = `
registerProcessor('mic-tap', class extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (ch) this.port.postMessage(ch.slice(0))
    return true
  }
})`

/** Turns the mic's float samples at `fromRate` into 16 kHz 16-bit PCM frames. */
function pcmEncoder(fromRate: number, send: (frame: ArrayBuffer) => void) {
  const step = fromRate / TARGET_RATE
  const frame = new Int16Array(Math.round(TARGET_RATE * SEND_EVERY_S))
  let filled = 0
  let pos = 0 // read position in the current input block, in input samples
  return (input: Float32Array) => {
    for (; pos < input.length; pos += step) {
      const i = Math.floor(pos)
      const next = i + 1 < input.length ? input[i + 1] : input[i]
      const v = input[i] + (next - input[i]) * (pos - i)
      frame[filled++] = Math.max(-1, Math.min(1, v)) * 0x7fff
      if (filled === frame.length) {
        send(frame.slice().buffer)
        filled = 0
      }
    }
    pos -= input.length
  }
}

/**
 * Listen until `signal` aborts (then resolves) or the mic or socket fails
 * (rejects). `onOpen` once audio is flowing; `onLevel` with the mic level (the
 * same scale as audio/capture.ts: ~10 is speech); `onEvent` for each event.
 */
export async function listenLive(opts: {
  signal: AbortSignal
  onOpen?: () => void
  onLevel?: (level: number) => void
  onEvent: (event: LiveEvent) => void
}): Promise<void> {
  const { signal, onOpen, onLevel, onEvent } = opts
  const abortError = () => new DOMException('listenLive aborted', 'AbortError')
  if (signal.aborted) throw abortError()

  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
  const ctx = new AudioContext()
  let ws: WebSocket | null = null
  const workletUrl = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }))
  const cleanup = () => {
    stream.getTracks().forEach((t) => t.stop())
    ctx.close().catch(() => {})
    URL.revokeObjectURL(workletUrl)
    ws?.close()
  }

  try {
    await ctx.audioWorklet.addModule(workletUrl)
    // Opened only now, so its open event can't fire before it's listened for.
    ws = new WebSocket(LISTEN_WS)
    ws.binaryType = 'arraybuffer'
    const socket = ws
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onerror = () => reject(new Error('live transcription socket failed'))
      signal.addEventListener('abort', () => reject(abortError()), { once: true })
    })
  } catch (e) {
    cleanup()
    throw e
  }

  const socket = ws
  const tap = new AudioWorkletNode(ctx, 'mic-tap')
  const encode = pcmEncoder(ctx.sampleRate, (frame) => socket.readyState === WebSocket.OPEN && socket.send(frame))
  let sum = 0
  let count = 0
  const levelEvery = ctx.sampleRate * LEVEL_EVERY_S
  tap.port.onmessage = (e: MessageEvent<Float32Array>) => {
    const samples = e.data
    encode(samples)
    for (const v of samples) sum += v * v
    count += samples.length
    if (count >= levelEvery) {
      onLevel?.(Math.sqrt(sum / count) * 128)
      sum = 0
      count = 0
    }
  }
  ctx.createMediaStreamSource(stream).connect(tap)
  // The tap outputs silence; connected, so every browser keeps it running.
  tap.connect(ctx.destination)
  socket.onmessage = (e) => onEvent(JSON.parse(e.data as string) as LiveEvent)
  onOpen?.()

  try {
    await new Promise<void>((resolve, reject) => {
      socket.onclose = () => reject(new Error('live transcription socket closed'))
      socket.onerror = () => reject(new Error('live transcription socket failed'))
      signal.addEventListener('abort', () => resolve(), { once: true })
      if (signal.aborted) resolve()
    })
  } finally {
    socket.onclose = null
    cleanup()
  }
}
