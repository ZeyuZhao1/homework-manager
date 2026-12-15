import { syncLimits } from '../../src/sync/protocol'
import { boundedBytes } from './auth'
import { ApiError } from './store'

export async function putAttachment(bucket: R2Bucket, key: string, request: Request, mime: string): Promise<R2Object> {
  const rawLength = request.headers.get('content-length')
  const options = { httpMetadata: { contentType: mime } }
  if (rawLength === null) {
    // R2 single-part writes need a known size. Keep the bounded path for
    // older clients or proxies that send chunked requests.
    return bucket.put(key, await boundedBytes(request, syncLimits.maxFileBytes), options)
  }

  const length = Number(rawLength)
  if (!/^\d+$/.test(rawLength) || !Number.isSafeInteger(length)) throw new ApiError(400,'Invalid content length')
  if (length > syncLimits.maxFileBytes) throw new ApiError(413,'File too large')
  if (!request.body) {
    if (length !== 0) throw new ApiError(400,'Invalid content length')
    return bucket.put(key, new Uint8Array(), options)
  }

  const { readable, writable } = new FixedLengthStream(length)
  const abort = new AbortController()
  const pipe = request.body.pipeTo(writable,{signal:abort.signal})
  const put = Promise.resolve().then(() => bucket.put(key,readable,options))
  try {
    const [object] = await Promise.all([put, pipe])
    return object
  } catch (error) {
    abort.abort()
    const [stored] = await Promise.allSettled([put, pipe])
    if (stored.status === 'fulfilled') await bucket.delete(key)
    throw error
  }
}
