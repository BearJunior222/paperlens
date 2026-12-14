import fs from 'fs'
import path from 'path'
import zlib from 'zlib'

/**
 * Generates crisp anti-aliased build/icon.png (256x256) and multi-size Windows
 * build/icon.ico (16, 32, 48, 64, 128, 256px) directly from build/icon-source.png
 * using pure Node.js (zero native dependencies).
 */

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowOffset = y * (width * 4 + 1)
    raw[rowOffset] = 0
    rgba.copy(raw, rowOffset + 1, y * width * 4, (y + 1) * width * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const idat = zlib.deflateSync(raw, { level: 9 })
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function paethPredictor(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

function decodePngRgba(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10]
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) {
      throw new Error('Invalid PNG signature in build/icon-source.png')
    }
  }

  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatChunks = []

  let offset = 8
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart)
      height = buf.readUInt32BE(dataStart + 4)
      bitDepth = buf[dataStart + 8]
      colorType = buf[dataStart + 9]
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(
      `Unsupported PNG format in build/icon-source.png (bitDepth=${bitDepth}, colorType=${colorType}); expected 8-bit RGB or RGBA.`
    )
  }

  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks))
  const raw = Buffer.alloc(height * stride)

  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)]
    const srcRow = y * (stride + 1) + 1
    const dstRow = y * stride
    for (let x = 0; x < stride; x++) {
      const val = inflated[srcRow + x]
      const a = x >= bpp ? raw[dstRow + x - bpp] : 0
      const b = y > 0 ? raw[dstRow - stride + x] : 0
      const c = x >= bpp && y > 0 ? raw[dstRow - stride + x - bpp] : 0
      let recon = val
      if (filter === 1) recon = (val + a) & 0xff
      else if (filter === 2) recon = (val + b) & 0xff
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 0xff
      else if (filter === 4) recon = (val + paethPredictor(a, b, c)) & 0xff
      raw[dstRow + x] = recon
    }
  }

  if (bpp === 4) {
    return { width, height, rgba: raw }
  }

  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
    rgba[j] = raw[i]
    rgba[j + 1] = raw[i + 1]
    rgba[j + 2] = raw[i + 2]
    rgba[j + 3] = 255
  }
  return { width, height, rgba }
}

/**
 * High-quality premultiplied-alpha area-average resampler (prevents dark halos
 * along transparent rounded corners when downsampling to small Windows ICO sizes).
 */
function resizeRgbaPremultiplied(srcWidth, srcHeight, srcRgba, dstSize) {
  if (srcWidth === dstSize && srcHeight === dstSize) {
    return Buffer.from(srcRgba)
  }

  const dst = Buffer.alloc(dstSize * dstSize * 4)
  const scaleX = srcWidth / dstSize
  const scaleY = srcHeight / dstSize

  for (let dy = 0; dy < dstSize; dy++) {
    const sy0 = dy * scaleY
    const sy1 = (dy + 1) * scaleY
    const iy0 = Math.floor(sy0)
    const iy1 = Math.min(srcHeight - 1, Math.ceil(sy1) - 1)

    for (let dx = 0; dx < dstSize; dx++) {
      const sx0 = dx * scaleX
      const sx1 = (dx + 1) * scaleX
      const ix0 = Math.floor(sx0)
      const ix1 = Math.min(srcWidth - 1, Math.ceil(sx1) - 1)

      let sumR = 0
      let sumG = 0
      let sumB = 0
      let sumA = 0
      let sumW = 0

      for (let sy = iy0; sy <= iy1; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0)
        if (wy <= 0) continue
        for (let sx = ix0; sx <= ix1; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0)
          if (wx <= 0) continue
          const w = wx * wy
          const sIdx = (sy * srcWidth + sx) * 4
          const a = srcRgba[sIdx + 3] / 255
          sumR += srcRgba[sIdx] * a * w
          sumG += srcRgba[sIdx + 1] * a * w
          sumB += srcRgba[sIdx + 2] * a * w
          sumA += a * w
          sumW += w
        }
      }

      const dIdx = (dy * dstSize + dx) * 4
      const outA = sumW > 0 ? sumA / sumW : 0
      if (outA > 1e-4) {
        dst[dIdx] = Math.min(255, Math.max(0, Math.round(sumR / sumA)))
        dst[dIdx + 1] = Math.min(255, Math.max(0, Math.round(sumG / sumA)))
        dst[dIdx + 2] = Math.min(255, Math.max(0, Math.round(sumB / sumA)))
        dst[dIdx + 3] = Math.min(255, Math.max(0, Math.round(outA * 255)))
      }
    }
  }

  return dst
}

function buildIcoFromPngs(entries) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // ICO type
  header.writeUInt16LE(entries.length, 4)

  const dirEntries = []
  let offset = 6 + entries.length * 16

  for (const { size, png } of entries) {
    const entry = Buffer.alloc(16)
    entry[0] = size >= 256 ? 0 : size
    entry[1] = size >= 256 ? 0 : size
    entry[2] = 0
    entry[3] = 0
    entry.writeUInt16LE(1, 4) // color planes
    entry.writeUInt16LE(32, 6) // bits per pixel
    entry.writeUInt32LE(png.length, 8)
    entry.writeUInt32LE(offset, 12)
    dirEntries.push(entry)
    offset += png.length
  }

  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.png)])
}

const buildDir = path.resolve(process.cwd(), 'build')
const sourcePath = path.join(buildDir, 'icon-source.png')
if (!fs.existsSync(sourcePath)) {
  throw new Error(`Missing icon master image: ${sourcePath}`)
}

const decoded = decodePngRgba(fs.readFileSync(sourcePath))
const sizes = [16, 32, 48, 64, 128, 256]
const pngEntries = sizes.map((size) => ({
  size,
  png: encodePng(
    size,
    size,
    resizeRgbaPremultiplied(decoded.width, decoded.height, decoded.rgba, size)
  )
}))

const png256 = pngEntries.find((e) => e.size === 256).png
fs.writeFileSync(path.join(buildDir, 'icon.png'), png256)
fs.writeFileSync(path.join(buildDir, 'icon.ico'), buildIcoFromPngs(pngEntries))

console.log(
  `Generated build/icon.png (256x256) and build/icon.ico (16..256px) from build/icon-source.png (${decoded.width}x${decoded.height}).`
)
